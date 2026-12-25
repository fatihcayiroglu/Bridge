// H.264 and HEVC through VideoToolbox, for videotoolbox.rs. Compiled with ARC. Pictures go in as I420
// and come out as NV12 planes; what is encoded is written as Annex B, with the parameter sets before
// every picture that stands for itself.
#pragma clang diagnostic ignored "-Wunguarded-availability"
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>

typedef void (*bridge_coded)(void *to, const uint8_t *data, size_t length, int key);
typedef void (*bridge_picture)(void *to, int width, int height, const uint8_t *y, size_t y_row, const uint8_t *uv, size_t uv_row);

static const uint8_t START[4] = {0, 0, 0, 1};

@interface BridgeCoder : NSObject {
@public
    VTCompressionSessionRef encoder;
    VTDecompressionSessionRef decoder;
    CMFormatDescriptionRef format;
    NSData *sets;
    BOOL hevc;
    int width, height;
    NSMutableData *coded;
    BOOL key;
    CVPixelBufferRef picture;
    OSStatus wrong;
    // Told of every picture as soon as it is written, on a thread of the system. Without it `encode` waits.
    bridge_coded tell;
    void *to;
    dispatch_semaphore_t room;
}
@end
@implementation BridgeCoder
- (void)dealloc {
    if (encoder) {
        VTCompressionSessionInvalidate(encoder);
        CFRelease(encoder);
    }
    if (decoder) {
        VTDecompressionSessionInvalidate(decoder);
        CFRelease(decoder);
    }
    if (format) CFRelease(format);
    if (picture) CVPixelBufferRelease(picture);
}
@end

static void encoded(void *of, void *frame, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
    (void)frame;
    (void)flags;
    BridgeCoder *coder = (__bridge BridgeCoder *)of;
    if (status != noErr || !sample) {
        // Without a sign of an error it was only left out.
        coder->wrong = status;
        if (coder->tell) {
            coder->tell(coder->to, NULL, 0, 0);
            dispatch_semaphore_signal(coder->room);
        }
        return;
    }
    NSMutableData *out = [NSMutableData new];
    CFArrayRef all = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    CFDictionaryRef about = all && CFArrayGetCount(all) ? CFArrayGetValueAtIndex(all, 0) : NULL;
    BOOL key = !about || !CFDictionaryContainsKey(about, kCMSampleAttachmentKey_NotSync);
    CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sample);
    if (key) {
        size_t count = 0;
        const uint8_t *set;
        size_t length;
        if (coder->hevc) CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(format, 0, NULL, NULL, &count, NULL);
        else CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, 0, NULL, NULL, &count, NULL);
        for (size_t at = 0; at < count; at++) {
            OSStatus got = coder->hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(format, at, &set, &length, NULL, NULL)
                                       : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, at, &set, &length, NULL, NULL);
            if (got != noErr) continue;
            [out appendBytes:START length:4];
            [out appendBytes:set length:length];
        }
    }
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    size_t length = block ? CMBlockBufferGetDataLength(block) : 0;
    NSMutableData *flat = [NSMutableData dataWithLength:length];
    if (!length || CMBlockBufferCopyDataBytes(block, 0, length, flat.mutableBytes) != noErr) {
        coder->wrong = -1;
        if (coder->tell) {
            coder->tell(coder->to, NULL, 0, 0);
            dispatch_semaphore_signal(coder->room);
        }
        return;
    }
    // Every unit has its length before it; the network wants a start code there.
    const uint8_t *bytes = flat.bytes;
    for (size_t at = 0; at + 4 <= length;) {
        uint32_t unit = CFSwapInt32BigToHost(*(const uint32_t *)(bytes + at));
        at += 4;
        if (unit > length - at) break;
        [out appendBytes:START length:4];
        [out appendBytes:bytes + at length:unit];
        at += unit;
    }
    if (coder->tell) {
        coder->tell(coder->to, out.bytes, out.length, key);
        dispatch_semaphore_signal(coder->room);
        return;
    }
    coder->coded = out;
    coder->key = key;
}

static void set(VTSessionRef session, CFStringRef key, CFTypeRef value) { VTSessionSetProperty(session, key, value); }

static void rate(BridgeCoder *coder, int fps, int kbps) {
    set(coder->encoder, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef) @(kbps * 1000));
    set(coder->encoder, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFTypeRef) @(fps));
}

// `hardware`: 1 when a part of the chip does it. NULL: this computer cannot encode this.
void *bridge_vt_encoder(int hevc, int width, int height, int fps, int kbps, int only_hardware, int *hardware) {
    @autoreleasepool {
        BridgeCoder *coder = [BridgeCoder new];
        coder->hevc = hevc != 0;
        coder->width = width;
        coder->height = height;
        NSMutableDictionary *which = [NSMutableDictionary new];
        which[(__bridge id)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder] = @YES;
        if (only_hardware) which[(__bridge id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] = @YES;
        NSDictionary *pictures = @{(__bridge id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange), (__bridge id)kCVPixelBufferIOSurfacePropertiesKey : @{}};
        OSStatus made = VTCompressionSessionCreate(NULL, width, height, hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264, (__bridge CFDictionaryRef)which,
                                                   (__bridge CFDictionaryRef)pictures, NULL, encoded, (__bridge void *)coder, &coder->encoder);
        if (made != noErr || !coder->encoder) return NULL;
        VTCompressionSessionRef session = coder->encoder;
        set(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
        set(session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
        set(session, kVTCompressionPropertyKey_ProfileLevel, hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel);
        // One that stands for itself is made when somebody asks for it.
        set(session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFTypeRef) @(100000));
        set(session, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFTypeRef) @(0));
        set(session, kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
        set(session, kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_ITU_R_709_2);
        set(session, kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_601_4);
        rate(coder, fps, kbps);
        if (VTCompressionSessionPrepareToEncodeFrames(session) != noErr) return NULL;
        CFBooleanRef uses = NULL;
        VTSessionCopyProperty(session, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, NULL, &uses);
        *hardware = uses == kCFBooleanTrue;
        if (uses) CFRelease(uses);
        return (void *)CFBridgingRetain(coder);
    }
}

void bridge_vt_rate(void *of, int fps, int kbps) { rate((__bridge BridgeCoder *)of, fps, kbps); }

// From now on nothing is waited for: `tell` hears of every picture that was given, in their order and
// with nothing where the encoder left one out. At most `most` are on their way.
void bridge_vt_flow(void *of, int most, void *to, bridge_coded tell) {
    BridgeCoder *coder = (__bridge BridgeCoder *)of;
    coder->room = dispatch_semaphore_create(most);
    coder->to = to;
    coder->tell = tell;
}

// Everything that is on its way has been told when this comes back.
void bridge_vt_finish(void *of) {
    BridgeCoder *coder = (__bridge BridgeCoder *)of;
    VTCompressionSessionCompleteFrames(coder->encoder, kCMTimeInvalid);
}

// 1: `tell` was called, or will be. 0: the encoder left this one out. -1: it failed.
int bridge_vt_encode(void *of, const uint8_t *y, const uint8_t *u, const uint8_t *v, int64_t at, int key, void *to, bridge_coded tell) {
    @autoreleasepool {
        BridgeCoder *coder = (__bridge BridgeCoder *)of;
        if (coder->tell) {
            if (coder->wrong != noErr) return -1;
            // One that takes a second for a picture is of no use.
            if (dispatch_semaphore_wait(coder->room, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC))) return -1;
        }
        CVPixelBufferPoolRef pool = VTCompressionSessionGetPixelBufferPool(coder->encoder);
        CVPixelBufferRef picture = NULL;
        if (!pool || CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &picture) != kCVReturnSuccess) {
            if (coder->tell) dispatch_semaphore_signal(coder->room);
            return -1;
        }
        CVPixelBufferLockBaseAddress(picture, 0);
        size_t wide = (size_t)coder->width, high = (size_t)coder->height;
        uint8_t *to_y = CVPixelBufferGetBaseAddressOfPlane(picture, 0), *to_uv = CVPixelBufferGetBaseAddressOfPlane(picture, 1);
        size_t y_row = CVPixelBufferGetBytesPerRowOfPlane(picture, 0), uv_row = CVPixelBufferGetBytesPerRowOfPlane(picture, 1);
        for (size_t row = 0; row < high; row++) memcpy(to_y + row * y_row, y + row * wide, wide);
        for (size_t row = 0; row < high / 2; row++) {
            uint8_t *out = to_uv + row * uv_row;
            const uint8_t *from_u = u + row * (wide / 2), *from_v = v + row * (wide / 2);
            for (size_t col = 0; col < wide / 2; col++) {
                out[2 * col] = from_u[col];
                out[2 * col + 1] = from_v[col];
            }
        }
        CVPixelBufferUnlockBaseAddress(picture, 0);
        coder->coded = nil;
        if (!coder->tell) coder->wrong = noErr;
        NSDictionary *how = key ? @{(__bridge id)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES} : nil;
        CMTime when = CMTimeMake(at, 90000);
        OSStatus sent = VTCompressionSessionEncodeFrame(coder->encoder, picture, when, kCMTimeInvalid, (__bridge CFDictionaryRef)how, NULL, NULL);
        CVPixelBufferRelease(picture);
        if (coder->tell) {
            if (sent != noErr) dispatch_semaphore_signal(coder->room);
            return sent == noErr ? 1 : -1;
        }
        if (sent != noErr || VTCompressionSessionCompleteFrames(coder->encoder, when) != noErr || coder->wrong != noErr) return -1;
        if (!coder->coded) return 0;
        tell(to, coder->coded.bytes, coder->coded.length, coder->key);
        return 1;
    }
}

static void decoded(void *of, void *frame, OSStatus status, VTDecodeInfoFlags flags, CVImageBufferRef picture, CMTime at, CMTime took) {
    (void)frame; (void)flags; (void)at; (void)took;
    BridgeCoder *coder = (__bridge BridgeCoder *)of;
    coder->wrong = status;
    if (coder->picture) CVPixelBufferRelease(coder->picture);
    coder->picture = picture ? CVPixelBufferRetain(picture) : NULL;
}

void *bridge_vt_decoder(int hevc) {
    BridgeCoder *coder = [BridgeCoder new];
    coder->hevc = hevc != 0;
    return (void *)CFBridgingRetain(coder);
}

// The parameter sets have changed: another decoder. The size was looked at before (`most`).
static BOOL prepare(BridgeCoder *coder, NSArray<NSData *> *sets, int most_side, int64_t most_area) {
    NSMutableData *all = [NSMutableData new];
    const uint8_t *starts[8];
    size_t lengths[8], count = MIN(sets.count, 8u);
    for (size_t at = 0; at < count; at++) {
        starts[at] = sets[at].bytes;
        lengths[at] = sets[at].length;
        [all appendData:sets[at]];
    }
    if (coder->decoder && [all isEqualToData:coder->sets]) return YES;
    CMFormatDescriptionRef format = NULL;
    OSStatus got = coder->hevc ? CMVideoFormatDescriptionCreateFromHEVCParameterSets(NULL, count, starts, lengths, 4, NULL, &format)
                               : CMVideoFormatDescriptionCreateFromH264ParameterSets(NULL, count, starts, lengths, 4, &format);
    if (got != noErr || !format) return NO;
    CMVideoDimensions size = CMVideoFormatDescriptionGetDimensions(format);
    if (size.width < 2 || size.height < 2 || size.width > most_side || size.height > most_side || (int64_t)size.width * size.height > most_area) {
        CFRelease(format);
        return NO;
    }
    if (coder->decoder) {
        VTDecompressionSessionInvalidate(coder->decoder);
        CFRelease(coder->decoder);
        coder->decoder = NULL;
    }
    if (coder->format) CFRelease(coder->format);
    coder->format = format;
    NSDictionary *pictures = @{(__bridge id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)};
    VTDecompressionOutputCallbackRecord back = {decoded, (__bridge void *)coder};
    if (VTDecompressionSessionCreate(NULL, format, NULL, (__bridge CFDictionaryRef)pictures, &back, &coder->decoder) != noErr) return NO;
    VTSessionSetProperty(coder->decoder, kVTDecompressionPropertyKey_RealTime, kCFBooleanTrue);
    coder->sets = all;
    return YES;
}

// 1: `tell` was called. 0: nothing to see yet. -1: it failed and needs one that stands for itself.
int bridge_vt_decode(void *of, const uint8_t *data, size_t length, int most_side, int64_t most_area, void *to, bridge_picture tell) {
    @autoreleasepool {
        BridgeCoder *coder = (__bridge BridgeCoder *)of;
        NSMutableArray<NSData *> *sets = [NSMutableArray new];
        NSMutableData *units = [NSMutableData new];
        size_t at = 0;
        // To the start code of the first unit, then from one to the next.
        while (at + 3 <= length && !(data[at] == 0 && data[at + 1] == 0 && data[at + 2] == 1)) at++;
        while (at + 3 < length) {
            size_t from = at + 3, next = from;
            while (next + 3 <= length && !(data[next] == 0 && data[next + 1] == 0 && data[next + 2] == 1)) next++;
            BOOL last = next + 3 > length;
            size_t end = last ? length : next;
            while (!last && end > from && data[end - 1] == 0) end--;
            if (end > from) {
                int kind = coder->hevc ? (data[from] >> 1) & 0x3f : data[from] & 0x1f;
                BOOL is_set = coder->hevc ? kind >= 32 && kind <= 34 : kind == 7 || kind == 8;
                if (is_set) [sets addObject:[NSData dataWithBytes:data + from length:end - from]];
                else {
                    uint32_t size = CFSwapInt32HostToBig((uint32_t)(end - from));
                    [units appendBytes:&size length:4];
                    [units appendBytes:data + from length:end - from];
                }
            }
            if (last) break;
            at = next;
        }
        if (sets.count >= (coder->hevc ? 3u : 2u) && !prepare(coder, sets, most_side, most_area)) return -1;
        if (!coder->decoder) return -1;
        if (!units.length) return 0;
        CMBlockBufferRef block = NULL;
        CMSampleBufferRef sample = NULL;
        size_t size = units.length;
        OSStatus got = CMBlockBufferCreateWithMemoryBlock(NULL, units.mutableBytes, size, kCFAllocatorNull, NULL, 0, size, 0, &block);
        if (got == noErr) got = CMSampleBufferCreateReady(NULL, block, coder->format, 1, 0, NULL, 1, &size, &sample);
        coder->wrong = noErr;
        if (got == noErr) got = VTDecompressionSessionDecodeFrame(coder->decoder, sample, 0, NULL, NULL);
        if (sample) CFRelease(sample);
        if (block) CFRelease(block);
        CVPixelBufferRef picture = coder->picture;
        coder->picture = NULL;
        if (got != noErr || coder->wrong != noErr || !picture) {
            if (picture) CVPixelBufferRelease(picture);
            return got == noErr && coder->wrong == noErr ? 0 : -1;
        }
        if (CVPixelBufferLockBaseAddress(picture, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess) {
            tell(to, (int)CVPixelBufferGetWidth(picture), (int)CVPixelBufferGetHeight(picture),
                 CVPixelBufferGetBaseAddressOfPlane(picture, 0), CVPixelBufferGetBytesPerRowOfPlane(picture, 0),
                 CVPixelBufferGetBaseAddressOfPlane(picture, 1), CVPixelBufferGetBytesPerRowOfPlane(picture, 1));
            CVPixelBufferUnlockBaseAddress(picture, kCVPixelBufferLock_ReadOnly);
        }
        CVPixelBufferRelease(picture);
        return 1;
    }
}

int bridge_vt_decoder_hardware(void *of) {
    BridgeCoder *coder = (__bridge BridgeCoder *)of;
    CFBooleanRef uses = NULL;
    if (!coder->decoder) return 0;
    VTSessionCopyProperty(coder->decoder, kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder, NULL, &uses);
    int yes = uses == kCFBooleanTrue;
    if (uses) CFRelease(uses);
    return yes;
}

void bridge_vt_close(void *of) {
    BridgeCoder *coder = CFBridgingRelease(of);
    (void)coder;
}
