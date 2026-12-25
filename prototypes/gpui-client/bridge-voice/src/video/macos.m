// Camera (AVFoundation) and screen (ScreenCaptureKit) of a Mac, for macos.rs. Compiled with ARC.
// One newest picture is kept; what nobody fetched in time is replaced. Nothing is written anywhere.
//
// Versions are asked for by hand and not with @available: that needs a part of the compiler's own
// library which rustc does not link.
#pragma clang diagnostic ignored "-Wunguarded-availability"
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
#import <AVFoundation/AVFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <dlfcn.h>

typedef void (*bridge_found)(void *to, int window, uint32_t id, const char *name, const char *app, int width, int height);
typedef void (*bridge_camera)(void *to, const char *id, const char *name);
typedef void (*bridge_picture)(void *to, int width, int height, const uint8_t *y, size_t y_row, const uint8_t *uv, size_t uv_row);

static const int64_t WAIT = 10 * NSEC_PER_SEC;

static BOOL since(NSInteger major, NSInteger minor) {
    NSOperatingSystemVersion v = {major, minor, 0};
    return [NSProcessInfo.processInfo isOperatingSystemAtLeastVersion:v];
}

// ScreenCaptureKit came with macOS 12.3 and Bridge starts on older ones too, so it is loaded when it
// is needed and not linked.
static void *kit(void) {
    static void *handle;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ handle = dlopen("/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit", RTLD_LAZY); });
    return handle;
}

static Class of_kit(NSString *name) { return kit() ? NSClassFromString(name) : Nil; }

static void say(char *out, size_t room, NSString *words) {
    if (out && room) strlcpy(out, words.UTF8String ?: "", room);
}

@interface BridgeSource : NSObject <SCStreamOutput, SCStreamDelegate, AVCaptureVideoDataOutputSampleBufferDelegate> {
  @public
    NSCondition *news;
    CVPixelBufferRef newest;
    BOOL ended;
    CGWindowID window;
    dispatch_queue_t queue;
    SCStream *stream;
    AVCaptureSession *session;
    NSMutableArray *watched;
}
@end

@implementation BridgeSource
- (instancetype)init {
    if ((self = [super init])) {
        news = [NSCondition new];
        watched = [NSMutableArray new];
        queue = dispatch_queue_create("bridge.capture", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (void)dealloc {
    if (newest) CVPixelBufferRelease(newest);
}

- (void)take:(CVPixelBufferRef)picture {
    [news lock];
    CVPixelBufferRef old = newest;
    newest = ended ? NULL : CVPixelBufferRetain(picture);
    [news signal];
    [news unlock];
    if (old) CVPixelBufferRelease(old);
}

- (void)end {
    [news lock];
    ended = YES;
    [news broadcast];
    [news unlock];
}

- (void)stream:(SCStream *)from didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
    CFArrayRef all = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if (!all || !CFArrayGetCount(all)) return;
    NSDictionary *about = (__bridge NSDictionary *)CFArrayGetValueAtIndex(all, 0);
    // Nothing changed, or nothing is there to see.
    NSString *const __unsafe_unretained *key = (NSString *const __unsafe_unretained *)dlsym(kit(), "SCStreamFrameInfoStatus");
    if (!key || [about[*key] integerValue] != SCFrameStatusComplete) return;
    CVPixelBufferRef picture = CMSampleBufferGetImageBuffer(sample);
    if (picture) [self take:picture];
}

- (void)stream:(SCStream *)from didStopWithError:(NSError *)why {
    [self end];
}

- (void)captureOutput:(AVCaptureOutput *)from didOutputSampleBuffer:(CMSampleBufferRef)sample fromConnection:(AVCaptureConnection *)by {
    CVPixelBufferRef picture = CMSampleBufferGetImageBuffer(sample);
    if (picture) [self take:picture];
}
@end

// ── the screen ──

int bridge_screen_allowed(void) { return CGPreflightScreenCaptureAccess(); }

// The system asks once; after that it is changed in its settings only.
int bridge_screen_ask(void) { return CGRequestScreenCaptureAccess(); }

static SCShareableContent *shareable(char *out, size_t room) {
    if (!since(12, 3) || !of_kit(@"SCShareableContent")) {
        say(out, room, @"macOS 12.3");
        return nil;
    }
    __block SCShareableContent *found = nil;
    __block NSString *wrong = @"timeout";
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [of_kit(@"SCShareableContent") getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *content, NSError *why) {
        found = content;
        wrong = why.localizedDescription ?: @"";
        dispatch_semaphore_signal(done);
    }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, WAIT)) || !found) {
        say(out, room, wrong);
        return nil;
    }
    return found;
}

int bridge_screens(void *to, bridge_found tell, char *out, size_t room) {
    @autoreleasepool {
        SCShareableContent *content = shareable(out, room);
        if (!content) return -1;
        for (SCDisplay *display in content.displays)
            tell(to, 0, display.displayID, "", "", (int)CGDisplayPixelsWide(display.displayID), (int)CGDisplayPixelsHigh(display.displayID));
        for (SCWindow *window in content.windows) {
            // Menus, docks and the like are no windows somebody wants to show.
            if (window.windowLayer != 0 || !window.title.length || window.frame.size.width < 100 || window.frame.size.height < 80) continue;
            tell(to, 1, window.windowID, window.title.UTF8String, window.owningApplication.applicationName.UTF8String ?: "",
                 (int)window.frame.size.width, (int)window.frame.size.height);
        }
        return 0;
    }
}

void *bridge_screen_open(int is_window, uint32_t id, int most_wide, int most_high, int fps, int *width, int *height, char *out, size_t room) {
    @autoreleasepool {
        SCShareableContent *content = shareable(out, room);
        if (!content) return NULL;
        SCContentFilter *filter = nil;
        CGSize size = CGSizeZero;
        if (is_window) {
            for (SCWindow *window in content.windows)
                if (window.windowID == id) {
                    filter = [[of_kit(@"SCContentFilter") alloc] initWithDesktopIndependentWindow:window];
                    size = window.frame.size;
                    // As sharp as it is on the screen it stands on.
                    double scale = 1;
                    CGPoint middle = {CGRectGetMidX(window.frame), CGRectGetMidY(window.frame)};
                    CGDirectDisplayID under = 0;
                    uint32_t count = 0;
                    if (CGGetDisplaysWithPoint(middle, 1, &under, &count) == kCGErrorSuccess && count) {
                        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(under);
                        if (mode && CGDisplayModeGetWidth(mode)) scale = (double)CGDisplayModeGetPixelWidth(mode) / CGDisplayModeGetWidth(mode);
                        if (mode) CGDisplayModeRelease(mode);
                    }
                    size.width *= scale;
                    size.height *= scale;
                }
        } else {
            for (SCDisplay *display in content.displays)
                if (display.displayID == id) {
                    filter = [[of_kit(@"SCContentFilter") alloc] initWithDisplay:display excludingWindows:@[]];
                    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(id);
                    size = mode ? CGSizeMake(CGDisplayModeGetPixelWidth(mode), CGDisplayModeGetPixelHeight(mode)) : CGSizeMake(display.width, display.height);
                    if (mode) CGDisplayModeRelease(mode);
                }
        }
        if (!filter || size.width < 2 || size.height < 2) {
            say(out, room, @"gone");
            return NULL;
        }
        double part = MIN(1, MIN(most_wide / size.width, most_high / size.height));
        *width = MAX(2, (int)(size.width * part) & ~1);
        *height = MAX(2, (int)(size.height * part) & ~1);

        SCStreamConfiguration *how = [of_kit(@"SCStreamConfiguration") new];
        how.width = *width;
        how.height = *height;
        how.scalesToFit = YES;
        how.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
        how.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_601_4;
        how.minimumFrameInterval = CMTimeMake(1, fps);
        how.queueDepth = 4;
        how.showsCursor = YES;

        BridgeSource *source = [BridgeSource new];
        source->window = is_window ? id : 0;
        source->stream = [[of_kit(@"SCStream") alloc] initWithFilter:filter configuration:how delegate:source];
        NSError *wrong = nil;
        if (![source->stream addStreamOutput:source type:SCStreamOutputTypeScreen sampleHandlerQueue:source->queue error:&wrong]) {
            say(out, room, wrong.localizedDescription);
            return NULL;
        }
        __block NSString *why = nil;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        [source->stream startCaptureWithCompletionHandler:^(NSError *error) {
            why = error.localizedDescription;
            dispatch_semaphore_signal(done);
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, WAIT))) {
            [source->stream stopCaptureWithCompletionHandler:nil];
            why = @"timeout";
        }
        if (why) {
            say(out, room, why);
            return NULL;
        }
        return (void *)CFBridgingRetain(source);
    }
}

// ── the camera ──

// 0: not allowed. 1: allowed. 2: not asked yet. 3: this program may not even ask.
int bridge_camera_allowed(void) {
    switch ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo]) {
        case AVAuthorizationStatusAuthorized: return 1;
        // The system ends a program that asks without having said what for.
        case AVAuthorizationStatusNotDetermined: return [NSBundle.mainBundle objectForInfoDictionaryKey:@"NSCameraUsageDescription"] ? 2 : 3;
        default: return 0;
    }
}

void bridge_camera_ask(void) {
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL yes) { (void)yes; }];
}

void bridge_cameras(void *to, bridge_camera tell) {
    @autoreleasepool {
        NSMutableArray *kinds = [@[ AVCaptureDeviceTypeBuiltInWideAngleCamera ] mutableCopy];
        if (since(14, 0)) [kinds addObjectsFromArray:@[ AVCaptureDeviceTypeExternal, AVCaptureDeviceTypeContinuityCamera ]];
        else [kinds addObject:@"AVCaptureDeviceTypeExternalUnknown"];
        AVCaptureDeviceDiscoverySession *all = [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:kinds mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified];
        for (AVCaptureDevice *device in all.devices) tell(to, device.uniqueID.UTF8String, device.localizedName.UTF8String);
    }
}

void *bridge_camera_open(const char *which, int most_high, int fps, char *out, size_t room) {
    @autoreleasepool {
        AVCaptureDevice *device = which ? [AVCaptureDevice deviceWithUniqueID:@(which)] : [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
        NSError *wrong = nil;
        AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:&wrong] : nil;
        if (!input) {
            say(out, room, wrong.localizedDescription ?: @"gone");
            return NULL;
        }
        BridgeSource *source = [BridgeSource new];
        AVCaptureSession *session = source->session = [AVCaptureSession new];
        [session beginConfiguration];
        for (NSString *preset in most_high >= 1080 ? @[ AVCaptureSessionPreset1920x1080, AVCaptureSessionPreset1280x720, AVCaptureSessionPreset640x480 ]
                               : most_high >= 720  ? @[ AVCaptureSessionPreset1280x720, AVCaptureSessionPreset640x480 ]
                               : most_high >= 540  ? @[ AVCaptureSessionPreset960x540, AVCaptureSessionPreset640x480 ]
                                                   : @[ AVCaptureSessionPreset640x480 ])
            if ([session canSetSessionPreset:preset]) {
                session.sessionPreset = preset;
                break;
            }
        AVCaptureVideoDataOutput *output = [AVCaptureVideoDataOutput new];
        output.videoSettings = @{(id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)};
        output.alwaysDiscardsLateVideoFrames = YES;
        [output setSampleBufferDelegate:source queue:source->queue];
        BOOL fits = [session canAddInput:input] && [session canAddOutput:output];
        if (fits) {
            [session addInput:input];
            [session addOutput:output];
        }
        // The preset alone does not make the pictures smaller on every Mac: here they are asked for.
        CMVideoDimensions full = CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription);
        if (fits && full.height > most_high) {
            NSMutableDictionary *how = [output.videoSettings mutableCopy];
            how[(id)kCVPixelBufferWidthKey] = @((int)((double)full.width * most_high / full.height) & ~1);
            how[(id)kCVPixelBufferHeightKey] = @(most_high & ~1);
            output.videoSettings = how;
        }
        [session commitConfiguration];
        if (!fits) {
            say(out, room, @"busy");
            return NULL;
        }
        // Not faster than wanted, where the camera can be told so.
        for (AVFrameRateRange *range in device.activeFormat.videoSupportedFrameRateRanges)
            if (range.minFrameRate <= fps && fps <= range.maxFrameRate && [device lockForConfiguration:nil]) {
                device.activeVideoMinFrameDuration = CMTimeMake(1, fps);
                [device unlockForConfiguration];
                break;
            }
        __weak BridgeSource *weak = source;
        void (^over)(NSNotification *) = ^(NSNotification *note) { (void)note; [weak end]; };
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [source->watched addObject:[center addObserverForName:AVCaptureDeviceWasDisconnectedNotification object:device queue:nil usingBlock:over]];
        [source->watched addObject:[center addObserverForName:AVCaptureSessionRuntimeErrorNotification object:session queue:nil usingBlock:over]];
        [session startRunning];
        if (!session.running) {
            for (id one in source->watched) [center removeObserver:one];
            say(out, room, @"busy");
            return NULL;
        }
        return (void *)CFBridgingRetain(source);
    }
}

// ── both ──

// Gives the newest picture to `tell`. 1: given. 0: none in time. -1: there will be none any more.
int bridge_source_next(void *of, int milliseconds, void *to, bridge_picture tell) {
    @autoreleasepool {
        BridgeSource *source = (__bridge BridgeSource *)of;
        NSDate *until = [NSDate dateWithTimeIntervalSinceNow:milliseconds / 1000.];
        [source->news lock];
        while (!source->newest && !source->ended && [source->news waitUntilDate:until]) {}
        CVPixelBufferRef picture = source->newest;
        source->newest = NULL;
        BOOL ended = source->ended;
        [source->news unlock];
        if (ended) {
            if (picture) CVPixelBufferRelease(picture);
            return -1;
        }
        if (!picture) {
            // Of a window that was closed nothing comes, without a word.
            if (!source->window) return 0;
            NSArray *still = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, source->window));
            return still.count ? 0 : -1;
        }
        int given = 0;
        if (CVPixelBufferGetPlaneCount(picture) == 2 && CVPixelBufferLockBaseAddress(picture, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess) {
            tell(to, (int)CVPixelBufferGetWidth(picture), (int)CVPixelBufferGetHeight(picture),
                 CVPixelBufferGetBaseAddressOfPlane(picture, 0), CVPixelBufferGetBytesPerRowOfPlane(picture, 0),
                 CVPixelBufferGetBaseAddressOfPlane(picture, 1), CVPixelBufferGetBytesPerRowOfPlane(picture, 1));
            CVPixelBufferUnlockBaseAddress(picture, kCVPixelBufferLock_ReadOnly);
            given = 1;
        }
        CVPixelBufferRelease(picture);
        return given;
    }
}

void bridge_source_close(void *of) {
    @autoreleasepool {
        BridgeSource *source = CFBridgingRelease(of);
        [source end];
        for (id one in source->watched) [NSNotificationCenter.defaultCenter removeObserver:one];
        [source->session stopRunning];
        if (source->stream) {
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            [source->stream stopCaptureWithCompletionHandler:^(NSError *why) { (void)why; dispatch_semaphore_signal(done); }];
            dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
        }
        // Whatever is on its way to it still.
        dispatch_sync(source->queue, ^{});
    }
}
