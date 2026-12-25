// Camera (AVFoundation) and screen (ScreenCaptureKit) of a Mac, for macos.rs. Compiled with ARC.
// One newest picture is kept; what nobody fetched in time is replaced. Nothing is written anywhere.
//
// Versions are asked for by hand and not with @available: that needs a part of the compiler's own
// library which rustc does not link.
#pragma clang diagnostic ignored "-Wunguarded-availability"
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>

typedef void (*bridge_found)(void *to, int window, uint32_t id, int pid, const char *name, const char *app, int width, int height, int fps);

// What is wanted of the screen. `Wish` in macos.rs is the same.
enum { BRIDGE_DISPLAY, BRIDGE_WINDOW, BRIDGE_APP };
typedef struct {
    int kind;
    // Of a display or a window; of a program its process.
    uint32_t id;
    // The short and the long side at most, and how many points in all.
    int most_short, most_long;
    double most_area;
    int fps;
    // The part of a display, from 0 to 1. Without a width: all of it.
    double x, y, wide, high;
    // Leave out of a display: this program, and the notes the system shows.
    int without_us, without_notices;
} bridge_wish;
typedef void (*bridge_camera)(void *to, const char *id, const char *name, int width, int height, int fps);
typedef void (*bridge_picture)(void *to, int width, int height, const uint8_t *y, size_t y_row, const uint8_t *uv, size_t uv_row);

static NSString *const NOTES = @"com.apple.notificationcenterui";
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
    pid_t program;
    // Of a display: which, how large it was when this began, and who shows the notes that are left
    // out. When one of them changes, what is captured is not what was asked for any more.
    CGDirectDisplayID display;
    CGSize was;
    pid_t notes;
    BOOL seeks, changed;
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

- (BOOL)stale {
    if (!display) return NO;
    if (!CGSizeEqualToSize(CGDisplayBounds(display).size, was)) return YES;
    if (notes && kill(notes, 0) != 0 && errno == ESRCH) return YES;
    return seeks && [NSRunningApplication runningApplicationsWithBundleIdentifier:NOTES].count;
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
    if (!picture) return;
    if ([self stale]) {
        // Not one picture of it: a part would show another place, a note would be seen.
        [news lock];
        changed = YES;
        [news unlock];
        [self end];
        return;
    }
    [self take:picture];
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

static SCShareableContent *shareable(BOOL seen, char *out, size_t room) {
    if (!since(12, 3) || !of_kit(@"SCShareableContent")) {
        say(out, room, @"macOS 12.3");
        return nil;
    }
    __block SCShareableContent *found = nil;
    __block NSString *wrong = @"timeout";
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [of_kit(@"SCShareableContent") getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:seen completionHandler:^(SCShareableContent *content, NSError *why) {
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

// How many pixels a point of this display has.
static double scale_of(CGDirectDisplayID display) {
    double scale = 1;
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (mode && CGDisplayModeGetWidth(mode)) scale = (double)CGDisplayModeGetPixelWidth(mode) / CGDisplayModeGetWidth(mode);
    if (mode) CGDisplayModeRelease(mode);
    return scale;
}

// How many pictures a second it shows. 0: it does not say.
static int rate_of(CGDirectDisplayID display) {
    for (NSScreen *screen in NSScreen.screens)
        if ([screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] == display) return (int)screen.maximumFramesPerSecond;
    return 0;
}

static SCDisplay *display_under(SCShareableContent *content, CGRect frame) {
    CGPoint middle = {CGRectGetMidX(frame), CGRectGetMidY(frame)};
    for (SCDisplay *display in content.displays)
        if (CGRectContainsPoint(display.frame, middle)) return display;
    return content.displays.firstObject;
}

int bridge_screens(void *to, bridge_found tell, char *out, size_t room) {
    @autoreleasepool {
        SCShareableContent *content = shareable(YES, out, room);
        if (!content) return -1;
        for (SCDisplay *display in content.displays)
            tell(to, 0, display.displayID, 0, "", "",
                 (int)(display.frame.size.width * scale_of(display.displayID)), (int)(display.frame.size.height * scale_of(display.displayID)), rate_of(display.displayID));
        for (SCWindow *window in content.windows) {
            // Menus, docks and the like are no windows somebody wants to show.
            if (window.windowLayer != 0 || !window.title.length || window.frame.size.width < 100 || window.frame.size.height < 80) continue;
            tell(to, 1, window.windowID, window.owningApplication.processID, window.title.UTF8String, window.owningApplication.applicationName.UTF8String ?: "",
                 (int)(window.frame.size.width * scale_of(display_under(content, window.frame).displayID)),
                 (int)(window.frame.size.height * scale_of(display_under(content, window.frame).displayID)),
                 rate_of(display_under(content, window.frame).displayID));
        }
        return 0;
    }
}

// What is to be seen, how large it is in pixels, and which part of a display. nil: it is gone.
// `source`: is told what it has to watch.
static SCContentFilter *filter_of(SCShareableContent *content, const bridge_wish *wish, CGSize *size, CGRect *part, BridgeSource *source) {
    *part = CGRectNull;
    if (wish->kind == BRIDGE_WINDOW) {
        for (SCWindow *window in content.windows)
            if (window.windowID == wish->id) {
                double scale = scale_of(display_under(content, window.frame).displayID);
                *size = CGSizeMake(window.frame.size.width * scale, window.frame.size.height * scale);
                return [[of_kit(@"SCContentFilter") alloc] initWithDesktopIndependentWindow:window];
            }
        return nil;
    }
    SCDisplay *display = nil;
    SCRunningApplication *program = nil;
    if (wish->kind == BRIDGE_APP) {
        for (SCWindow *window in content.windows)
            if (window.owningApplication.processID == (pid_t)wish->id && window.windowLayer == 0 && window.onScreen) {
                program = window.owningApplication;
                display = display_under(content, window.frame);
                break;
            }
        if (!program) return nil;
    } else {
        for (SCDisplay *one in content.displays)
            if (one.displayID == wish->id) display = one;
    }
    if (!display) return nil;
    if (source) {
        source->display = display.displayID;
        source->was = CGDisplayBounds(display.displayID).size;
        source->seeks = wish->without_notices && !program;
    }
    double scale = scale_of(display.displayID);
    CGSize points = display.frame.size;
    if (wish->wide > 0 && wish->high > 0) {
        // On whole pixels, and an even number of them: anything else is blurred by the system.
        double wide = points.width * scale, high = points.height * scale;
        double x = round(wish->x * wide), y = round(wish->y * high);
        double w = MAX(2, 2 * round(wish->wide * wide / 2)), h = MAX(2, 2 * round(wish->high * high / 2));
        if (x + w > wide) w -= 2;
        if (y + h > high) h -= 2;
        *part = CGRectMake(x / scale, y / scale, MAX(2, w) / scale, MAX(2, h) / scale);
        points = part->size;
    }
    *size = CGSizeMake(points.width * scale, points.height * scale);
    if (program) return [[of_kit(@"SCContentFilter") alloc] initWithDisplay:display includingApplications:@[ program ] exceptingWindows:@[]];
    NSMutableArray *without = [NSMutableArray new];
    for (SCRunningApplication *one in content.applications)
        if (wish->without_us && one.processID == getpid()) {
            [without addObject:one];
        } else if (wish->without_notices && [one.bundleIdentifier isEqualToString:NOTES]) {
            [without addObject:one];
            if (source) {
                source->notes = one.processID;
                source->seeks = NO;
            }
        }
    return [[of_kit(@"SCContentFilter") alloc] initWithDisplay:display excludingApplications:without exceptingWindows:@[]];
}

static SCStreamConfiguration *configuration_of(const bridge_wish *wish, CGSize size, CGRect part) {
    double less = MIN(1, MIN(wish->most_short / MIN(size.width, size.height), wish->most_long / MAX(size.width, size.height)));
    less = MIN(less, sqrt(wish->most_area / (size.width * size.height)));
    SCStreamConfiguration *how = [of_kit(@"SCStreamConfiguration") new];
    how.width = MAX(2, (int)(size.width * less) & ~1);
    how.height = MAX(2, (int)(size.height * less) & ~1);
    how.scalesToFit = YES;
    how.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    how.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_601_4;
    how.minimumFrameInterval = CMTimeMake(1, wish->fps);
    how.queueDepth = 4;
    how.showsCursor = YES;
    if (!CGRectIsNull(part)) how.sourceRect = part;
    return how;
}

static int give(CVPixelBufferRef picture, void *to, bridge_picture tell) {
    if (CVPixelBufferGetPlaneCount(picture) != 2 || CVPixelBufferLockBaseAddress(picture, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return 0;
    tell(to, (int)CVPixelBufferGetWidth(picture), (int)CVPixelBufferGetHeight(picture),
         CVPixelBufferGetBaseAddressOfPlane(picture, 0), CVPixelBufferGetBytesPerRowOfPlane(picture, 0),
         CVPixelBufferGetBaseAddressOfPlane(picture, 1), CVPixelBufferGetBytesPerRowOfPlane(picture, 1));
    CVPixelBufferUnlockBaseAddress(picture, kCVPixelBufferLock_ReadOnly);
    return 1;
}

// One picture of each of these, without capturing on. How many were given; -1: this system cannot.
// `tell` is also called for the others, without a picture, so that the caller can count along.
int bridge_screen_stills(const bridge_wish *wishes, int count, void *to, bridge_picture tell) {
    @autoreleasepool {
        if (!since(14, 0) || !of_kit(@"SCScreenshotManager")) return -1;
        SCShareableContent *content = shareable(YES, NULL, 0);
        if (!content) return -1;
        int given = 0;
        for (int at = 0; at < count; at++) @autoreleasepool {
            CGSize size;
            CGRect part;
            SCContentFilter *filter = filter_of(content, &wishes[at], &size, &part, nil);
            __block CMSampleBufferRef sample = NULL;
            if (filter && size.width >= 2 && size.height >= 2) {
                dispatch_semaphore_t done = dispatch_semaphore_create(0);
                [of_kit(@"SCScreenshotManager") captureSampleBufferWithFilter:filter configuration:configuration_of(&wishes[at], size, part) completionHandler:^(CMSampleBufferRef taken, NSError *why) {
                    (void)why;
                    if (taken) sample = (CMSampleBufferRef)CFRetain(taken);
                    dispatch_semaphore_signal(done);
                }];
                // One that comes later than this is lost, with its memory; it does not happen in practice.
                if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, WAIT))) return given;
            }
            CVPixelBufferRef picture = sample ? CMSampleBufferGetImageBuffer(sample) : NULL;
            if (picture && give(picture, to, tell)) given++;
            else tell(to, 0, 0, NULL, 0, NULL, 0);
            if (sample) CFRelease(sample);
        }
        return given;
    }
}

// The sign of a program: `side` times `side` pixels, blue first, multiplied by their opacity.
int bridge_icon(int pid, int side, uint8_t *out) {
    @autoreleasepool {
        NSImage *sign = [NSRunningApplication runningApplicationWithProcessIdentifier:pid].icon;
        if (!sign) return 0;
        CGColorSpaceRef colours = CGColorSpaceCreateDeviceRGB();
        CGContextRef context = CGBitmapContextCreate(out, side, side, 8, side * 4, colours, kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
        CGColorSpaceRelease(colours);
        if (!context) return 0;
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithCGContext:context flipped:NO];
        [sign drawInRect:NSMakeRect(0, 0, side, side)];
        [NSGraphicsContext restoreGraphicsState];
        CGContextRelease(context);
        return 1;
    }
}

void *bridge_screen_open(const bridge_wish *wish, int *width, int *height, char *out, size_t room) {
    @autoreleasepool {
        // Also what is not on screen now: a note of the system that comes later is left out as well.
        SCShareableContent *content = shareable(NO, out, room);
        if (!content) return NULL;
        CGSize size = CGSizeZero;
        CGRect part;
        BridgeSource *source = [BridgeSource new];
        SCContentFilter *filter = filter_of(content, wish, &size, &part, source);
        if (!filter || size.width < 2 || size.height < 2) {
            say(out, room, @"gone");
            return NULL;
        }
        SCStreamConfiguration *how = configuration_of(wish, size, part);
        *width = (int)how.width;
        *height = (int)how.height;
        source->window = wish->kind == BRIDGE_WINDOW ? wish->id : 0;
        source->program = wish->kind == BRIDGE_APP ? (pid_t)wish->id : 0;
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
        for (AVCaptureDevice *device in all.devices) {
            CMVideoDimensions most = {0, 0};
            double fps = 0;
            for (AVCaptureDeviceFormat *format in device.formats) {
                CMVideoDimensions size = CMVideoFormatDescriptionGetDimensions(format.formatDescription);
                if ((int64_t)size.width * size.height > (int64_t)most.width * most.height) most = size;
                for (AVFrameRateRange *range in format.videoSupportedFrameRateRanges) fps = MAX(fps, range.maxFrameRate);
            }
            tell(to, device.uniqueID.UTF8String, device.localizedName.UTF8String, most.width, most.height, (int)(fps + 0.5));
        }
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
        AVCaptureVideoDataOutput *output = [AVCaptureVideoDataOutput new];
        output.videoSettings = @{(id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)};
        output.alwaysDiscardsLateVideoFrames = YES;
        [output setSampleBufferDelegate:source queue:source->queue];
        BOOL fits = [session canAddInput:input] && [session canAddOutput:output];
        if (fits) {
            [session addInput:input];
            [session addOutput:output];
        }
        // The smallest that is large enough and quick enough; else the quickest, else the largest.
        AVCaptureDeviceFormat *best = nil;
        AVFrameRateRange *pace = nil;
        CMVideoDimensions full = {0, 0};
        for (AVCaptureDeviceFormat *format in device.formats) {
            CMVideoDimensions size = CMVideoFormatDescriptionGetDimensions(format.formatDescription);
            for (AVFrameRateRange *range in format.videoSupportedFrameRateRanges) {
                BOOL large = size.height >= most_high, was_large = full.height >= most_high;
                BOOL quick = range.maxFrameRate + 0.5 >= fps, was_quick = pace && pace.maxFrameRate + 0.5 >= fps;
                BOOL better = !best || (quick != was_quick ? quick : large != was_large ? large : large ? size.height < full.height : size.height > full.height);
                // Of the same height the widest: a camera cuts the sides off for the others.
                if (best && quick == was_quick && size.height == full.height) better = size.width > full.width;
                if (better) best = format, pace = range, full = size;
            }
        }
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
        __weak BridgeSource *weak = source;
        void (^over)(NSNotification *) = ^(NSNotification *note) { (void)note; [weak end]; };
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [source->watched addObject:[center addObserverForName:AVCaptureDeviceWasDisconnectedNotification object:device queue:nil usingBlock:over]];
        [source->watched addObject:[center addObserverForName:AVCaptureSessionRuntimeErrorNotification object:session queue:nil usingBlock:over]];
        // Held until it runs, or the session goes back to a format of its own.
        BOOL held = best && [device lockForConfiguration:nil];
        if (held) {
            device.activeFormat = best;
            CMTime each = pace.minFrameRate <= fps && fps <= pace.maxFrameRate ? CMTimeMake(1, fps) : pace.minFrameDuration;
            device.activeVideoMinFrameDuration = each;
        }
        [session startRunning];
        if (held) [device unlockForConfiguration];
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
// -2: neither, but because the display or what is left out of it changed; it can be opened again.
int bridge_source_next(void *of, int milliseconds, void *to, bridge_picture tell) {
    @autoreleasepool {
        BridgeSource *source = (__bridge BridgeSource *)of;
        NSDate *until = [NSDate dateWithTimeIntervalSinceNow:milliseconds / 1000.];
        [source->news lock];
        while (!source->newest && !source->ended && [source->news waitUntilDate:until]) {}
        CVPixelBufferRef picture = source->newest;
        source->newest = NULL;
        BOOL ended = source->ended, changed = source->changed;
        [source->news unlock];
        if (ended) {
            if (picture) CVPixelBufferRelease(picture);
            return changed ? -2 : -1;
        }
        if ([source stale]) {
            if (picture) CVPixelBufferRelease(picture);
            return -2;
        }
        if (!picture) {
            // Of a window that was closed, or a program that ended, nothing comes, without a word.
            if (source->program) return kill(source->program, 0) == 0 || errno == EPERM ? 0 : -1;
            if (!source->window) return 0;
            NSArray *still = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, source->window));
            return still.count ? 0 : -1;
        }
        int given = give(picture, to, tell);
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

// Whether a window says that it is not to be captured. What it shows then is up to the system.
int bridge_window_guarded(uint32_t id) {
    @autoreleasepool {
        NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, id));
        NSNumber *shares = [all.firstObject objectForKey:(__bridge NSString *)kCGWindowSharingState];
        return shares && shares.intValue == kCGWindowSharingNone;
    }
}
