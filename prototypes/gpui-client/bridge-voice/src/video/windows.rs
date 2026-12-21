//! Windows Graphics Capture for monitors and windows, plus Media Foundation for cameras.
//!
//! No frame content leaves this module except through `next_frame`; nothing is logged or written.

use std::{
    marker::PhantomData,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};

use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{
    ERROR_SUCCESS, GetLastError, HMODULE, HWND, LPARAM, RECT, SetLastError,
};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::{
    DISPLAY_DEVICE_ACTIVE, DISPLAY_DEVICEW, EnumDisplayDevicesW, EnumDisplayMonitors,
    GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
};
use windows::Win32::Media::MediaFoundation::{
    IMF2DBuffer2, IMFActivate, IMFAttributes, IMFMediaSource, IMFSourceReader,
    MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
    MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
    MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
    MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING,
    MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED,
    MF_SOURCE_READERF_ENDOFSTREAM, MF_SOURCE_READERF_ERROR,
    MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED, MF_VERSION, MF2DBuffer_LockFlags_Read,
    MFCreateAttributes, MFCreateMediaType, MFCreateSourceReaderFromMediaSource,
    MFEnumDeviceSources, MFMediaType_Video, MFSTARTUP_FULL, MFShutdown, MFStartup,
    MFVideoFormat_NV12,
};
use windows::Win32::System::Com::{
    CO_MTA_USAGE_COOKIE, COINIT_MULTITHREADED, CoDecrementMTAUsage, CoIncrementMTAUsage,
    CoInitializeEx, CoTaskMemFree, CoUninitialize,
};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::{
    EDD_GET_DEVICE_INTERFACE_NAME, EnumWindows, GA_ROOT, GWL_EXSTYLE, GetAncestor, GetShellWindow,
    GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, MONITORINFOF_PRIMARY, WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, GUID, Interface, PCWSTR, PWSTR};

use super::{VideoSource, frame::I420Frame};

/// Errors are reported as text: they reach the user as a "could not start sharing" message.
pub type CaptureResult<T> = Result<T, String>;

fn err(ctx: &str) -> impl Fn(windows::core::Error) -> String + '_ {
    move |e| format!("{ctx}: {e}")
}

/// Scope one successful COM initialization to its calling thread.
struct ComApartment(PhantomData<Rc<()>>);

impl ComApartment {
    fn mta() -> CaptureResult<Self> {
        // SAFETY: no reserved pointer. This guard cannot move to another thread.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(err("CoInitializeEx"))?;
        Ok(Self(PhantomData))
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        // SAFETY: balances exactly one successful initialization on this thread.
        unsafe { CoUninitialize() };
    }
}

struct MtaLease(CO_MTA_USAGE_COOKIE);

// SAFETY: COM permits decrementing this opaque usage cookie from another
// thread. Only this guard owns the cookie and no pointer is dereferenced.
unsafe impl Send for MtaLease {}

impl MtaLease {
    fn acquire() -> CaptureResult<Self> {
        // SAFETY: keeps the MTA alive until the paired decrement in Drop.
        unsafe { CoIncrementMTAUsage() }
            .map(Self)
            .map_err(err("CoIncrementMTAUsage"))
    }
}

impl Drop for MtaLease {
    fn drop(&mut self) {
        // SAFETY: this cookie came from a successful increment and is used once.
        let _ = unsafe { CoDecrementMTAUsage(self.0) };
    }
}

// ---------------------------------------------------------------- screen (WGC)

/// A monitor selected by the caller. Display list order and friendly names are not identifiers.
#[derive(Clone, PartialEq, Eq)]
pub struct MonitorSelection {
    adapter: Vec<u16>,
    displays: Vec<Vec<u16>>,
    fallback_handle: Option<usize>,
}

impl std::fmt::Debug for MonitorSelection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MonitorSelection").finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct ScreenInfo {
    pub selection: MonitorSelection,
    pub name: String,
    pub primary: bool,
    pub size: (u32, u32),
}

/// A window selected by the caller. Win32 window handles can be reused by another process or thread.
#[derive(Clone, PartialEq, Eq)]
pub struct WindowSelection {
    handle: usize,
    process: u32,
    thread: u32,
}

impl std::fmt::Debug for WindowSelection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WindowSelection").finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct WindowInfo {
    pub selection: WindowSelection,
    pub title: String,
    pub size: (u32, u32),
}

fn wide_contents(buffer: &[u16]) -> &[u16] {
    &buffer[..buffer
        .iter()
        .position(|&code| code == 0)
        .unwrap_or(buffer.len())]
}

fn rect_size(rect: RECT) -> Option<(u32, u32)> {
    let width = rect.right.checked_sub(rect.left)?.try_into().ok()?;
    let height = rect.bottom.checked_sub(rect.top)?.try_into().ok()?;
    Some((width, height))
}

fn monitor_targets() -> CaptureResult<Vec<(ScreenInfo, HMONITOR)>> {
    let mut monitors = Vec::<HMONITOR>::new();
    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _: HDC,
        _: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        // SAFETY: EnumDisplayMonitors calls back synchronously with the live collector below.
        unsafe { &mut *(data.0 as *mut Vec<HMONITOR>) }.push(monitor);
        true.into()
    }
    // SAFETY: no clip/DC or borrowed pointers other than the live, exclusive collector.
    unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM(&mut monitors as *mut _ as isize),
        )
    }
    .ok()
    .map_err(err("EnumDisplayMonitors"))?;
    Ok(monitors
        .into_iter()
        .filter_map(|handle| monitor_info(handle).map(|info| (info, handle)))
        .collect())
}

fn monitor_info(handle: HMONITOR) -> Option<ScreenInfo> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    // SAFETY: this is MONITORINFOEXW's leading MONITORINFO field and its size selects the full struct.
    if !unsafe { GetMonitorInfoW(handle, &mut info.monitorInfo) }.as_bool() {
        return None;
    }
    let adapter = wide_contents(&info.szDevice).to_owned();
    if adapter.is_empty() {
        return None;
    }
    let size = rect_size(info.monitorInfo.rcMonitor)?;
    if size.0 < 2 || size.1 < 2 {
        return None;
    }
    let primary = info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0;
    let mut name = None;
    let mut displays = Vec::new();
    for index in 0.. {
        let mut display = DISPLAY_DEVICEW {
            cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        // SAFETY: szDevice is the system-provided null-terminated adapter name.
        if !unsafe {
            EnumDisplayDevicesW(
                PCWSTR(info.szDevice.as_ptr()),
                index,
                &mut display,
                EDD_GET_DEVICE_INTERFACE_NAME,
            )
        }
        .as_bool()
        {
            break;
        }
        if display.StateFlags.0 & DISPLAY_DEVICE_ACTIVE.0 == 0 {
            continue;
        }
        let label = wide_contents(&display.DeviceString);
        if name.is_none() && !label.is_empty() {
            name = Some(String::from_utf16_lossy(label));
        }
        let id = wide_contents(&display.DeviceID);
        if !id.is_empty() {
            displays.push(id.to_vec());
        }
    }
    // Mirrored displays can share an adapter; compare the full sorted set of physical interfaces.
    // Virtual drivers can omit those interfaces. Bind that fallback to the current monitor handle too.
    displays.sort_unstable();
    displays.dedup();
    let fallback_handle = displays.is_empty().then_some(handle.0 as usize);
    let name = name.unwrap_or_else(|| String::from_utf16_lossy(&adapter));
    Some(ScreenInfo {
        selection: MonitorSelection {
            adapter,
            displays,
            fallback_handle,
        },
        name,
        primary,
        size,
    })
}

pub fn list_screens() -> CaptureResult<Vec<ScreenInfo>> {
    Ok(monitor_targets()?
        .into_iter()
        .map(|(info, _)| info)
        .collect())
}

fn window_pickable(
    visible: bool,
    shell: bool,
    tool: bool,
    minimized: bool,
    cloaked: Option<bool>,
    title: &str,
    size: (u32, u32),
) -> bool {
    visible
        && !shell
        && !tool
        && !minimized
        && cloaked == Some(false)
        && !title.trim().is_empty()
        && size.0 >= 8
        && size.1 >= 8
}

fn window_identity(handle: HWND) -> Option<WindowSelection> {
    let mut process = 0;
    // SAFETY: reads the owning thread and writes the owning process to our stack variable.
    let thread = unsafe { GetWindowThreadProcessId(handle, Some(&mut process)) };
    (thread != 0 && process != 0).then_some(WindowSelection {
        handle: handle.0 as usize,
        process,
        thread,
    })
}

fn window_info(handle: HWND) -> Option<WindowInfo> {
    let selection = window_identity(handle)?;
    // SAFETY: all arguments to these Win32 queries are owned here. Never capture during discovery.
    unsafe {
        let visible = IsWindowVisible(handle).as_bool();
        let shell = handle == GetShellWindow();
        let minimized = IsIconic(handle).as_bool();
        if !visible || shell || minimized || GetAncestor(handle, GA_ROOT) != handle {
            return None;
        }
        SetLastError(ERROR_SUCCESS);
        let style = GetWindowLongW(handle, GWL_EXSTYLE);
        if style == 0 && GetLastError() != ERROR_SUCCESS {
            return None;
        }
        let tool = style as u32 & WS_EX_TOOLWINDOW.0 != 0;
        let mut cloak = 0u32;
        let cloaked =
            DwmGetWindowAttribute(handle, DWMWA_CLOAKED, (&mut cloak as *mut u32).cast(), 4)
                .ok()
                .map(|()| cloak != 0);
        if tool || cloaked != Some(false) {
            return None;
        }
        let mut rect = RECT::default();
        GetWindowRect(handle, &mut rect).ok()?;
        let size = rect_size(rect)?;
        let mut title = [0u16; 1024];
        let len = GetWindowTextW(handle, &mut title).max(0) as usize;
        let title = String::from_utf16_lossy(title.get(..len)?);
        if !window_pickable(visible, shell, tool, minimized, cloaked, &title, size)
            || window_identity(handle).as_ref() != Some(&selection)
        {
            return None;
        }
        Some(WindowInfo {
            selection,
            title,
            size,
        })
    }
}

pub fn list_windows() -> CaptureResult<Vec<WindowInfo>> {
    let mut handles = Vec::<HWND>::new();
    unsafe extern "system" fn collect(handle: HWND, data: LPARAM) -> BOOL {
        // SAFETY: EnumWindows calls back synchronously with the live collector below.
        unsafe { &mut *(data.0 as *mut Vec<HWND>) }.push(handle);
        true.into()
    }
    // SAFETY: the callback has exclusive access to the live collector for this call.
    unsafe { EnumWindows(Some(collect), LPARAM(&mut handles as *mut _ as isize)) }
        .map_err(err("EnumWindows"))?;
    Ok(handles.into_iter().filter_map(window_info).collect())
}

/// A caller-selected monitor or window through Windows Graphics Capture. Each call returns the newest
/// captured picture (frames that arrived in between are dropped, as a screen share should).
pub struct WgcSource {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    item: GraphicsCaptureItem,
    closed_token: i64,
    closed: Arc<AtomicBool>,
    staging: Option<(ID3D11Texture2D, u32, u32)>,
    picture_size: (u32, u32),
    size: (u32, u32),
    fps: u32,
    next: Option<Instant>,
    deadline: Duration,
    _mta: MtaLease,
}

impl WgcSource {
    /// Used by the explicit primary-monitor probe and physical acceptance fixture.
    pub fn primary_monitor(fps: u32) -> CaptureResult<Self> {
        let selected = list_screens()?
            .into_iter()
            .find(|info| info.primary)
            .ok_or("no primary monitor is available")?
            .selection;
        Self::monitor(&selected, fps)
    }

    pub fn monitor(selected: &MonitorSelection, fps: u32) -> CaptureResult<Self> {
        let _com = ComApartment::mta()?;
        let mut matching = monitor_targets()?
            .into_iter()
            .filter(|(info, _)| &info.selection == selected);
        let (_, handle) = matching
            .next()
            .ok_or("selected monitor is no longer available")?;
        if matching.next().is_some() {
            return Err("selected monitor has an ambiguous device identity".into());
        }
        let factory = capture_factory()?;
        // SAFETY: the handle comes from fresh monitor enumeration for the selected identity.
        let item: GraphicsCaptureItem =
            unsafe { factory.CreateForMonitor(handle) }.map_err(err("CreateForMonitor"))?;
        Self::for_item(item, fps, || {
            monitor_info(handle).is_some_and(|info| &info.selection == selected)
        })
    }

    pub fn window(selected: &WindowSelection, fps: u32) -> CaptureResult<Self> {
        let _com = ComApartment::mta()?;
        let handle = HWND(selected.handle as *mut _);
        let still_selected = || window_info(handle).is_some_and(|info| &info.selection == selected);
        if !still_selected() {
            return Err("selected window is no longer available for sharing".into());
        }
        let factory = capture_factory()?;
        // SAFETY: the window was freshly validated against the caller's selected identity.
        let item: GraphicsCaptureItem =
            unsafe { factory.CreateForWindow(handle) }.map_err(err("CreateForWindow"))?;
        Self::for_item(item, fps, still_selected)
    }

    /// Older Windows versions have no border readback. Their normal OS capture border stays on.
    pub fn is_border_required(&self) -> Option<bool> {
        self.session.IsBorderRequired().ok()
    }

    fn for_item(
        item: GraphicsCaptureItem,
        fps: u32,
        still_selected: impl Fn() -> bool,
    ) -> CaptureResult<Self> {
        let mta = MtaLease::acquire()?;
        let mut device = None;
        let mut context = None;
        // SAFETY: standard D3D11 device creation with out-parameters owned by this function.
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        }
        .map_err(err("D3D11CreateDevice"))?;
        let device: ID3D11Device = device.ok_or("D3D11CreateDevice returned no device")?;
        let context: ID3D11DeviceContext =
            context.ok_or("D3D11CreateDevice returned no context")?;
        let winrt_device = winrt_device(&device)?;

        let item_size = item.Size().map_err(err("GraphicsCaptureItem::Size"))?;
        let size =
            capture_size(item_size.Width, item_size.Height).ok_or("invalid capture target size")?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            item_size,
        )
        .map_err(err("Direct3D11CaptureFramePool::CreateFreeThreaded"))?;
        let session = pool
            .CreateCaptureSession(&item)
            .map_err(err("CreateCaptureSession"))?;
        // Windows enables its sharing border by default. Refuse to start if the supported API
        // reports it off and cannot restore it. There is no border bypass in this capture path.
        if session.IsBorderRequired().is_ok_and(|required| !required) {
            session
                .SetIsBorderRequired(true)
                .map_err(err("SetIsBorderRequired"))?;
            if !session
                .IsBorderRequired()
                .map_err(err("IsBorderRequired"))?
            {
                return Err("Windows capture border is not enabled".into());
            }
        }
        let _ = session.SetIsCursorCaptureEnabled(true);
        let closed = Arc::new(AtomicBool::new(false));
        let target_closed = closed.clone();
        let closed_token = item
            .Closed(&TypedEventHandler::new(move |_, _| {
                target_closed.store(true, Ordering::Release);
                Ok(())
            }))
            .map_err(err("observe capture target closure"))?;
        let source = Self {
            device,
            context,
            pool,
            session,
            item,
            closed_token,
            closed,
            staging: None,
            picture_size: size,
            size,
            fps: fps.max(1),
            next: None,
            deadline: Duration::from_secs(2),
            _mta: mta,
        };
        if source.closed.load(Ordering::Acquire) || !still_selected() {
            return Err("selected target changed before capture".into());
        }
        source.session.StartCapture().map_err(err("StartCapture"))?;
        Ok(source)
    }

    /// Copies the newest available capture frame into an I420 picture, or `None` if no frame is
    /// pending. `Err` is a capture failure (device lost, item closed).
    fn grab(&mut self) -> CaptureResult<Option<I420Frame>> {
        // windows-rs represents the documented empty (null) result with an empty error code.
        let mut newest = None;
        loop {
            match self.pool.TryGetNextFrame() {
                Ok(frame) => newest = Some(frame),
                Err(error) if error.code().0 == 0 => break,
                Err(error) => return Err(err("FramePool::TryGetNextFrame")(error)),
            }
        }
        let Some(frame) = newest else { return Ok(None) };
        let captured = Instant::now();
        let surface = frame
            .Surface()
            .map_err(err("Direct3D11CaptureFrame::Surface"))?;
        let access: IDirect3DDxgiInterfaceAccess =
            surface.cast().map_err(err("surface as DXGI access"))?;
        // SAFETY: the capture surface is a D3D11 texture on our device (pool created from it).
        let texture: ID3D11Texture2D =
            unsafe { access.GetInterface() }.map_err(err("GetInterface<ID3D11Texture2D>"))?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: GetDesc writes into the provided struct.
        unsafe { texture.GetDesc(&mut desc) };
        let content = frame.ContentSize().map_err(err("ContentSize"))?;
        let Some(new_size) = capture_size(content.Width, content.Height) else {
            return Ok(None);
        };
        let w = new_size.0.min(desc.Width & !1);
        let h = new_size.1.min(desc.Height & !1);
        if w < 2 || h < 2 {
            return Ok(None);
        }
        let staging = match &self.staging {
            Some((t, sw, sh)) if *sw == desc.Width && *sh == desc.Height => t.clone(),
            _ => {
                let mut sdesc = desc;
                sdesc.Usage = D3D11_USAGE_STAGING;
                sdesc.BindFlags = 0;
                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                sdesc.MiscFlags = 0;
                let mut t = None;
                // SAFETY: creates a CPU-readable copy target with the capture texture's format/size.
                unsafe { self.device.CreateTexture2D(&sdesc, None, Some(&mut t)) }
                    .map_err(err("CreateTexture2D(staging)"))?;
                let t = t.ok_or("CreateTexture2D returned no texture")?;
                self.staging = Some((t.clone(), desc.Width, desc.Height));
                t
            }
        };
        // SAFETY: copy GPU→staging on the immediate context; `map_staging` maps and unmaps.
        unsafe { self.context.CopyResource(&staging, &texture) };
        let out = self.map_staging(&staging, w, h, captured)?;
        self.picture_size = (w, h);
        // Track size changes (resolution change, rotation): the pool is recreated at the new size.
        if new_size != self.size {
            self.size = new_size;
            drop(frame);
            let device = winrt_device(&self.device)?;
            self.pool
                .Recreate(
                    &device,
                    DirectXPixelFormat::B8G8R8A8UIntNormalized,
                    2,
                    content,
                )
                .map_err(err("FramePool::Recreate"))?;
        }
        Ok(Some(out))
    }

    fn map_staging(
        &self,
        staging: &ID3D11Texture2D,
        w: u32,
        h: u32,
        captured: Instant,
    ) -> CaptureResult<I420Frame> {
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: maps a staging texture created with CPU read access; unmapped before return. The
        // slice covers `h` rows of `RowPitch` bytes, which Map guarantees for this subresource.
        unsafe {
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
        }
        .map_err(err("Map(staging)"))?;
        let stride = mapped.RowPitch as usize;
        let result = match stride.checked_mul(h as usize) {
            Some(len)
                if len <= isize::MAX as usize
                    && !mapped.pData.is_null()
                    && stride / 4 >= w as usize =>
            {
                // SAFETY: this staging resource has at least h rows of stride bytes.
                let bytes = unsafe { std::slice::from_raw_parts(mapped.pData.cast::<u8>(), len) };
                Ok(I420Frame::from_bgrx(w, h, bytes, stride, captured))
            }
            _ => Err("invalid mapped capture texture".into()),
        };
        // SAFETY: matched with this call's successful Map above.
        unsafe { self.context.Unmap(staging, 0) };
        result
    }

    /// WGC only delivers frames when the screen changes. For a static screen the encoder still needs
    /// pictures at a steady rate: re-read the staging texture's last content.
    fn repeat_last(&self) -> Option<I420Frame> {
        let (staging, _, _) = self.staging.as_ref()?;
        // The most recent texture may still be from the old pool size after a resize.
        let (w, h) = self.picture_size;
        self.map_staging(staging, w, h, Instant::now()).ok()
    }
}

fn capture_size(width: i32, height: i32) -> Option<(u32, u32)> {
    (width >= 2 && height >= 2).then_some(((width as u32) & !1, (height as u32) & !1))
}

fn capture_factory() -> CaptureResult<IGraphicsCaptureItemInterop> {
    if !GraphicsCaptureSession::IsSupported().map_err(err("GraphicsCaptureSession::IsSupported"))? {
        return Err("Windows Graphics Capture is not supported on this system".into());
    }
    windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
        .map_err(err("GraphicsCaptureItem interop factory"))
}

fn winrt_device(device: &ID3D11Device) -> CaptureResult<IDirect3DDevice> {
    let dxgi: IDXGIDevice = device.cast().map_err(err("ID3D11Device as IDXGIDevice"))?;
    // SAFETY: wraps the DXGI device in its WinRT projection; the caller keeps the device alive.
    unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
        .map_err(err("CreateDirect3D11DeviceFromDXGIDevice"))?
        .cast()
        .map_err(err("IInspectable as IDirect3DDevice"))
}

impl VideoSource for WgcSource {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let _com = ComApartment::mta().ok()?;
        let period = Duration::from_secs(1) / self.fps;
        let due = *self.next.get_or_insert_with(Instant::now);
        let now = Instant::now();
        if due > now {
            std::thread::sleep(due - now);
        }
        self.next = Some(due.max(now) + period);
        // Wait (bounded) for a changed frame; a static screen repeats the last picture.
        let start = Instant::now();
        loop {
            if self.closed.load(Ordering::Acquire) {
                return None;
            }
            let frame = self.grab();
            if self.closed.load(Ordering::Acquire) {
                return None;
            }
            match frame {
                Ok(Some(f)) => return Some(f),
                Ok(None) if self.staging.is_some() => return self.repeat_last(),
                Ok(None) if start.elapsed() < self.deadline => {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Ok(None) | Err(_) => return None,
            }
        }
    }
    fn fps(&self) -> u32 {
        self.fps
    }
    fn size(&self) -> (u32, u32) {
        self.size
    }
}

impl Drop for WgcSource {
    fn drop(&mut self) {
        let _com = ComApartment::mta().ok();
        let _ = self.session.Close();
        let _ = self.pool.Close();
        let _ = self.item.RemoveClosed(self.closed_token);
    }
}

// ---------------------------------------------------------------- camera (Media Foundation)

/// A video capture device listed by Media Foundation.
#[derive(Debug, Clone)]
pub struct CameraInfo {
    pub index: usize,
    pub name: String,
    pub selection: CameraSelection,
}

/// Media Foundation's persistent capture device link, kept opaque to callers and logs.
#[derive(Clone, PartialEq, Eq)]
pub struct CameraSelection(Vec<u16>);

impl std::fmt::Debug for CameraSelection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CameraSelection").finish_non_exhaustive()
    }
}

struct MfRuntime {
    _com: ComApartment,
}
impl MfRuntime {
    fn start() -> CaptureResult<Self> {
        let com = ComApartment::mta()?;
        // SAFETY: MFStartup is reference counted; balanced by MFShutdown in Drop.
        unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) }.map_err(err("MFStartup"))?;
        Ok(Self { _com: com })
    }
}
impl Drop for MfRuntime {
    fn drop(&mut self) {
        // SAFETY: balances the MFStartup above.
        let _ = unsafe { MFShutdown() };
    }
}

fn enum_cameras() -> CaptureResult<Vec<IMFActivate>> {
    let mut attrs: Option<IMFAttributes> = None;
    // SAFETY: attribute store creation and device enumeration; the returned array is freed below
    // after its elements are moved out.
    unsafe {
        MFCreateAttributes(&mut attrs, 1).map_err(err("MFCreateAttributes"))?;
        let attrs = attrs.ok_or("MFCreateAttributes returned nothing")?;
        attrs
            .SetGUID(
                &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
                &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
            )
            .map_err(err("SetGUID(SOURCE_TYPE)"))?;
        let mut list: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count = 0u32;
        MFEnumDeviceSources(&attrs, &mut list, &mut count).map_err(err("MFEnumDeviceSources"))?;
        let mut out = Vec::with_capacity(count as usize);
        for i in 0..count as usize {
            if let Some(a) = (*list.add(i)).take() {
                out.push(a);
            }
        }
        CoTaskMemFree(Some(list as *const _));
        Ok(out)
    }
}

/// Lists the system's cameras (names as Windows shows them).
pub fn list_cameras() -> CaptureResult<Vec<CameraInfo>> {
    let _mf = MfRuntime::start()?;
    let mut out = Vec::new();
    for (index, a) in enum_cameras()?.iter().enumerate() {
        let Ok(selection) = camera_identity(a) else {
            continue;
        };
        let name = device_attribute(a, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME)
            .ok()
            .filter(|name| !name.is_empty())
            .map(|name| String::from_utf16_lossy(&name))
            .unwrap_or_else(|| format!("Camera {}", index + 1));
        out.push(CameraInfo {
            index,
            name,
            selection,
        });
    }
    Ok(out)
}

fn device_attribute(activate: &IMFActivate, key: &GUID) -> CaptureResult<Vec<u16>> {
    let mut data = PWSTR::null();
    let mut len = 0;
    // SAFETY: COM allocates the output string which is copied before being freed.
    unsafe {
        activate
            .GetAllocatedString(key, &mut data, &mut len)
            .map_err(err("read camera attribute"))?;
        if data.is_null() {
            return Err("camera attribute returned no string".into());
        }
        let value = std::slice::from_raw_parts(data.0, len as usize).to_vec();
        CoTaskMemFree(Some(data.0.cast()));
        Ok(value)
    }
}

fn camera_identity(activate: &IMFActivate) -> CaptureResult<CameraSelection> {
    let identity = device_attribute(
        activate,
        &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK,
    )?;
    if identity.is_empty() {
        return Err("camera returned an empty device identity".into());
    }
    Ok(CameraSelection(identity))
}

/// A camera through the Media Foundation source reader, delivered as NV12 (advanced video processing
/// decodes MJPG/YUY2 cameras) and converted to I420. `ReadSample` is synchronous and paced by the
/// camera itself.
pub struct MfCameraSource {
    request: Option<mpsc::SyncSender<()>>,
    frames: mpsc::Receiver<Option<I420Frame>>,
    worker: Option<JoinHandle<()>>,
    size: (u32, u32),
    fps: u32,
    mode: String,
}

struct CameraReader {
    reader: IMFSourceReader,
    _source: IMFMediaSource,
    size: (u32, u32),
    fps: u32,
    mode: String,
    _mf: MfRuntime,
}

impl MfCameraSource {
    /// Index-based entry retained for the explicitly invoked legacy probe and physical test.
    pub fn open(index: usize, fps_hint: u32) -> CaptureResult<Self> {
        Self::on_worker(move || CameraReader::open(index, fps_hint))
    }

    pub fn open_selected(selection: &CameraSelection, fps_hint: u32) -> CaptureResult<Self> {
        let selection = selection.clone();
        Self::on_worker(move || CameraReader::open_selected(&selection, fps_hint))
    }

    fn on_worker(
        open: impl FnOnce() -> CaptureResult<CameraReader> + Send + 'static,
    ) -> CaptureResult<Self> {
        let (ready, initialized) = mpsc::sync_channel(1);
        let (request, calls) = mpsc::sync_channel(0);
        let (output, frames) = mpsc::sync_channel(0);
        let worker = std::thread::Builder::new()
            .name("bridge-mf-camera".into())
            .spawn(move || {
                let mut reader = match open() {
                    Ok(reader) => reader,
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return;
                    }
                };
                if ready
                    .send(Ok((reader.size, reader.fps, reader.mode.clone())))
                    .is_err()
                {
                    return;
                }
                // Media Foundation interfaces never leave this COM apartment. Only owned frames cross.
                while calls.recv().is_ok() {
                    let frame = reader.read().ok().flatten();
                    let ended = frame.is_none();
                    if output.send(frame).is_err() || ended {
                        break;
                    }
                }
            })
            .map_err(|error| format!("start camera worker: {error}"))?;
        let (size, fps, mode) = initialized
            .recv()
            .map_err(|_| "camera worker exited during initialization")??;
        Ok(Self {
            request: Some(request),
            frames,
            worker: Some(worker),
            size,
            fps,
            mode,
        })
    }

    /// The negotiated Media Foundation camera mode.
    pub fn mode(&self) -> &str {
        &self.mode
    }
}

impl Drop for MfCameraSource {
    fn drop(&mut self) {
        self.request.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl CameraReader {
    fn open(index: usize, fps_hint: u32) -> CaptureResult<Self> {
        let mf = MfRuntime::start()?;
        let mut cams = enum_cameras()?;
        if index >= cams.len() {
            return Err(format!("camera {index} not found ({} cameras)", cams.len()));
        }
        let activate = cams.swap_remove(index);
        Self::open_activation(activate, mf, fps_hint)
    }

    fn open_selected(selection: &CameraSelection, fps_hint: u32) -> CaptureResult<Self> {
        let mf = MfRuntime::start()?;
        let mut matching = enum_cameras()?
            .into_iter()
            .filter(|a| camera_identity(a).is_ok_and(|identity| &identity == selection));
        let activate = matching
            .next()
            .ok_or("selected camera is no longer available")?;
        if matching.next().is_some() {
            return Err("selected camera has an ambiguous device identity".into());
        }
        Self::open_activation(activate, mf, fps_hint)
    }

    fn open_activation(activate: IMFActivate, mf: MfRuntime, fps_hint: u32) -> CaptureResult<Self> {
        // SAFETY: COM activation and source-reader setup; every object is owned by `Self`.
        unsafe {
            let source: IMFMediaSource = activate
                .ActivateObject()
                .map_err(err("ActivateObject<IMFMediaSource>"))?;
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 1).map_err(err("MFCreateAttributes"))?;
            let attrs = attrs.ok_or("MFCreateAttributes returned nothing")?;
            attrs
                .SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)
                .map_err(err("SetUINT32(ADVANCED_VIDEO_PROCESSING)"))?;
            let reader = MFCreateSourceReaderFromMediaSource(&source, &attrs)
                .map_err(err("MFCreateSourceReaderFromMediaSource"))?;
            let stream = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
            // Pick the device's own mode first. A UVC camera's default is often uncompressed YUY2,
            // which USB 2.0 bandwidth caps near 10 fps at 720p; its MJPG modes reach 30 fps. Choose
            // the mode that reaches `fps_hint` at the largest size up to 1280x720, then ask the reader
            // for NV12 at that size (it inserts the MJPG/YUY2 decoder itself).
            let native = best_native_type(&reader, stream, fps_hint.max(1));
            let mut native_desc = String::from("device default");
            if let Some((index, desc)) = native {
                let t = reader
                    .GetNativeMediaType(stream, index)
                    .map_err(err("GetNativeMediaType"))?;
                reader
                    .SetCurrentMediaType(stream, None, &t)
                    .map_err(err("SetCurrentMediaType(native)"))?;
                native_desc = desc;
            }
            let mt = MFCreateMediaType().map_err(err("MFCreateMediaType"))?;
            mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(err("SetGUID(MAJOR_TYPE)"))?;
            mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .map_err(err("SetGUID(SUBTYPE NV12)"))?;
            if let Ok(cur) = reader.GetCurrentMediaType(stream) {
                if let Ok(size) = cur.GetUINT64(&MF_MT_FRAME_SIZE) {
                    let _ = mt.SetUINT64(&MF_MT_FRAME_SIZE, size);
                }
                if let Ok(rate) = cur.GetUINT64(&MF_MT_FRAME_RATE) {
                    let _ = mt.SetUINT64(&MF_MT_FRAME_RATE, rate);
                }
            }
            reader
                .SetCurrentMediaType(stream, None, &mt)
                .map_err(err("SetCurrentMediaType(NV12)"))?;
            let size = current_nv12_size(&reader, stream)?;
            Ok(Self {
                reader,
                _source: source,
                size,
                fps: fps_hint.max(1),
                mode: native_desc,
                _mf: mf,
            })
        }
    }

    fn read(&mut self) -> CaptureResult<Option<I420Frame>> {
        let stream = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        loop {
            let mut flags = 0u32;
            let mut sample = None;
            // SAFETY: synchronous ReadSample with owned out-parameters.
            unsafe {
                self.reader
                    .ReadSample(stream, 0, None, Some(&mut flags), None, Some(&mut sample))
            }
            .map_err(err("ReadSample"))?;
            if flags & (MF_SOURCE_READERF_ERROR.0 as u32) != 0 {
                return Err("camera stream error".into());
            }
            if flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32) != 0 {
                return Ok(None);
            }
            if flags
                & ((MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0
                    | MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED.0) as u32)
                != 0
            {
                self.size = current_nv12_size(&self.reader, stream)?;
            }
            let Some(sample) = sample else { continue }; // stream tick / gap: read again
            let captured = Instant::now();
            let (w, h) = self.size;
            // SAFETY: each buffer is locked for reading, its bounds validated, then unlocked.
            unsafe {
                let buffer = sample
                    .ConvertToContiguousBuffer()
                    .map_err(err("ConvertToContiguousBuffer"))?;
                if let Ok(b2d) = buffer.cast::<IMF2DBuffer2>() {
                    let mut scan0 = std::ptr::null_mut();
                    let mut start = std::ptr::null_mut();
                    let mut pitch = 0i32;
                    let mut len = 0;
                    b2d.Lock2DSize(
                        MF2DBuffer_LockFlags_Read,
                        &mut scan0,
                        &mut pitch,
                        &mut start,
                        &mut len,
                    )
                    .map_err(err("Lock2DSize"))?;
                    let f = if pitch > 0 && !start.is_null() && !scan0.is_null() {
                        let pitch = pitch as usize;
                        (scan0 as usize)
                            .checked_sub(start as usize)
                            .and_then(|offset| (len as usize).checked_sub(offset))
                            .and_then(|remaining| nv12_len(w, h, pitch, remaining))
                            .map(|bytes| {
                                nv12_to_i420(
                                    w,
                                    h,
                                    std::slice::from_raw_parts(scan0, bytes),
                                    pitch,
                                    captured,
                                )
                            })
                    } else {
                        None
                    };
                    b2d.Unlock2D().map_err(err("Unlock2D"))?;
                    return f
                        .map(Some)
                        .ok_or_else(|| "invalid or bottom-up NV12 buffer".to_string());
                }
                // Lock exposes the packed format on buffers without the bounded 2D interface.
                let mut data = std::ptr::null_mut();
                let mut len = 0u32;
                buffer
                    .Lock(&mut data, None, Some(&mut len))
                    .map_err(err("IMFMediaBuffer::Lock"))?;
                let f = nv12_len(w, h, w as usize, len as usize)
                    .filter(|_| !data.is_null())
                    .map(|bytes| {
                        nv12_to_i420(
                            w,
                            h,
                            std::slice::from_raw_parts(data, bytes),
                            w as usize,
                            captured,
                        )
                    });
                buffer.Unlock().map_err(err("IMFMediaBuffer::Unlock"))?;
                return f
                    .map(Some)
                    .ok_or_else(|| format!("invalid packed NV12 buffer: {len} bytes"));
            }
        }
    }
}

fn current_nv12_size(reader: &IMFSourceReader, stream: u32) -> CaptureResult<(u32, u32)> {
    // SAFETY: reads attributes on the current source-reader output type.
    let current =
        unsafe { reader.GetCurrentMediaType(stream) }.map_err(err("GetCurrentMediaType"))?;
    let subtype = unsafe { current.GetGUID(&MF_MT_SUBTYPE) }.map_err(err("GetGUID(SUBTYPE)"))?;
    if subtype != MFVideoFormat_NV12 {
        return Err("camera output changed away from NV12".into());
    }
    let packed =
        unsafe { current.GetUINT64(&MF_MT_FRAME_SIZE) }.map_err(err("GetUINT64(FRAME_SIZE)"))?;
    let (w, h) = ((packed >> 32) as u32, packed as u32);
    if w < 2 || h < 2 || !w.is_multiple_of(2) || !h.is_multiple_of(2) {
        return Err(format!("unsupported NV12 frame size {w}x{h}"));
    }
    Ok((w, h))
}

fn nv12_len(width: u32, height: u32, pitch: usize, available: usize) -> Option<usize> {
    if width < 2
        || height < 2
        || !width.is_multiple_of(2)
        || !height.is_multiple_of(2)
        || pitch < width as usize
    {
        return None;
    }
    let rows = (height as usize).checked_add(height as usize / 2)?;
    let bytes = pitch.checked_mul(rows)?;
    (bytes <= available && bytes <= isize::MAX as usize).then_some(bytes)
}

impl VideoSource for MfCameraSource {
    fn next_frame(&mut self) -> Option<I420Frame> {
        self.request.as_ref()?.send(()).ok()?;
        let frame = self.frames.recv().ok().flatten()?;
        self.size = (frame.width, frame.height);
        Some(frame)
    }
    fn fps(&self) -> u32 {
        self.fps
    }
    fn size(&self) -> (u32, u32) {
        self.size
    }
}

/// Chooses the camera's native mode: among modes reaching `want_fps`, the largest frame up to
/// 1280x720 (the web client's camera ceiling); if none reaches it, the fastest mode at that size cap.
/// Returns the native type index and a description such as `MJPG 1280x720@30`.
unsafe fn best_native_type(
    reader: &IMFSourceReader,
    stream: u32,
    want_fps: u32,
) -> Option<(u32, String)> {
    let mut best: Option<(u32, String, bool, u64, f64)> = None; // (index, desc, reaches fps, pixels, fps)
    for index in 0..256u32 {
        // SAFETY: enumerates the reader's native types until MF_E_NO_MORE_TYPES.
        let Ok(t) = (unsafe { reader.GetNativeMediaType(stream, index) }) else {
            break;
        };
        let (Ok(size), Ok(rate), Ok(sub)) = (
            unsafe { t.GetUINT64(&MF_MT_FRAME_SIZE) },
            unsafe { t.GetUINT64(&MF_MT_FRAME_RATE) },
            unsafe { t.GetGUID(&MF_MT_SUBTYPE) },
        ) else {
            continue;
        };
        let (w, h) = ((size >> 32) as u32, (size & 0xffff_ffff) as u32);
        let (num, den) = ((rate >> 32) as u32, (rate & 0xffff_ffff) as u32);
        if w == 0 || h == 0 || den == 0 || w > 1280 || h > 720 {
            continue;
        }
        let fps = num as f64 / den as f64;
        let fourcc: String = sub
            .data1
            .to_le_bytes()
            .iter()
            .map(|&b| if b.is_ascii_graphic() { b as char } else { '?' })
            .collect();
        let desc = format!("{fourcc} {w}x{h}@{fps:.0}");
        let reaches = fps + 0.5 >= want_fps as f64;
        let pixels = w as u64 * h as u64;
        let better = match &best {
            None => true,
            Some((_, _, br, bp, bf)) => {
                (reaches, if reaches { pixels as f64 } else { fps }, pixels)
                    > (*br, if *br { *bp as f64 } else { *bf }, *bp)
            }
        };
        if better {
            best = Some((index, desc, reaches, pixels, fps));
        }
    }
    best.map(|(i, d, ..)| (i, d))
}

/// NV12 (Y plane, then interleaved UV at half resolution, same pitch) → packed I420.
pub fn nv12_to_i420(
    width: u32,
    height: u32,
    src: &[u8],
    pitch: usize,
    captured: Instant,
) -> I420Frame {
    let (w, h) = ((width & !1) as usize, (height & !1) as usize);
    let (cw, ch) = (w / 2, h / 2);
    let mut u = vec![0u8; cw * ch];
    let mut v = vec![0u8; cw * ch];
    let uv = &src[pitch * height as usize..];
    for row in 0..ch {
        let line = &uv[row * pitch..row * pitch + w];
        for col in 0..cw {
            u[row * cw + col] = line[col * 2];
            v[row * cw + col] = line[col * 2 + 1];
        }
    }
    I420Frame::from_planes(
        w as u32,
        h as u32,
        [(src, pitch), (&u, cw), (&v, cw)],
        captured,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_picker_excludes_unavailable_or_unidentifiable_targets() {
        let normal = (true, false, false, false, Some(false), "title", (8, 8));
        assert!(window_pickable(
            normal.0, normal.1, normal.2, normal.3, normal.4, normal.5, normal.6
        ));
        for (visible, shell, tool, minimized, cloaked, title, size) in [
            (false, false, false, false, Some(false), "title", (8, 8)),
            (true, true, false, false, Some(false), "title", (8, 8)),
            (true, false, true, false, Some(false), "title", (8, 8)),
            (true, false, false, true, Some(false), "title", (8, 8)),
            (true, false, false, false, Some(true), "title", (8, 8)),
            (true, false, false, false, None, "title", (8, 8)),
            (true, false, false, false, Some(false), "  ", (8, 8)),
            (true, false, false, false, Some(false), "title", (7, 8)),
            (true, false, false, false, Some(false), "title", (8, 7)),
        ] {
            assert!(!window_pickable(
                visible, shell, tool, minimized, cloaked, title, size
            ));
        }
    }

    #[test]
    fn a_recycled_window_handle_does_not_match_the_selection() {
        let selected = WindowSelection {
            handle: 10,
            process: 20,
            thread: 30,
        };
        assert_eq!(selected, selected.clone());
        assert_ne!(
            selected,
            WindowSelection {
                process: 21,
                ..selected
            }
        );
        assert_ne!(
            selected,
            WindowSelection {
                thread: 31,
                ..selected
            }
        );
        assert_ne!(
            selected,
            WindowSelection {
                handle: 11,
                ..selected
            }
        );
    }

    #[test]
    fn capture_identities_distinguish_replacements_with_the_same_display_label_or_index() {
        let adapter: Vec<u16> = "display1".encode_utf16().collect();
        let original = MonitorSelection {
            adapter: adapter.clone(),
            displays: vec![vec![1]],
            fallback_handle: None,
        };
        let replacement = MonitorSelection {
            adapter: adapter.clone(),
            displays: vec![vec![2]],
            fallback_handle: None,
        };
        assert_ne!(original, replacement);
        let fallback = MonitorSelection {
            adapter,
            displays: Vec::new(),
            fallback_handle: Some(2),
        };
        let fallback_replacement = MonitorSelection {
            fallback_handle: Some(3),
            ..fallback.clone()
        };
        assert_ne!(fallback, fallback_replacement);
        assert_ne!(CameraSelection(vec![1]), CameraSelection(vec![2]));
    }

    #[test]
    fn capture_sizes_are_bounded_by_actual_buffer_geometry() {
        assert_eq!(capture_size(641, 361), Some((640, 360)));
        assert_eq!(capture_size(-1, 360), None);
        assert_eq!(nv12_len(4, 2, 6, 18), Some(18));
        assert_eq!(nv12_len(4, 2, 6, 17), None);
        assert_eq!(nv12_len(4, 2, 2, 18), None);
        assert_eq!(nv12_len(4, 3, 6, 24), None);
        assert_eq!(nv12_len(4, 2, usize::MAX, usize::MAX), None);
    }

    #[test]
    fn nv12_converts_planes_with_padding_pitch() {
        // 4x2 picture, pitch 6 (2 bytes of row padding), UV interleaved below Y.
        let pitch = 6;
        let mut src = vec![0u8; pitch * 3];
        src[..4].copy_from_slice(&[10, 11, 12, 13]);
        src[pitch..pitch + 4].copy_from_slice(&[20, 21, 22, 23]);
        src[2 * pitch..2 * pitch + 4].copy_from_slice(&[100, 200, 101, 201]);
        let f = nv12_to_i420(4, 2, &src, pitch, Instant::now());
        assert_eq!((f.width, f.height), (4, 2));
        assert_eq!(f.y(), &[10, 11, 12, 13, 20, 21, 22, 23]);
        assert_eq!(f.u(), &[100, 101]);
        assert_eq!(f.v(), &[200, 201]);
    }
}
