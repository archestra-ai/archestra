//! The look on Windows: the person's choice of light or dark for apps and
//! high contrast, read where Windows keeps them, and applied to the menu
//! and the dialogs of the tray icon.
//!
//! `uxtheme.dll` and `dwmapi.dll` are loaded here, at run time, so that a
//! command in a terminal never loads them. A function that is not there
//! leaves that part as Windows draws it.
//!
//! Popup menus follow dark only through functions that `uxtheme.dll`
//! exports by number and that Microsoft does not document, which many
//! programs use: `SetPreferredAppMode` (135), `AllowDarkModeForWindow`
//! (133), `RefreshImmersiveColorPolicyState` (104) and `FlushMenuThemes`
//! (136). They are called from build 18362 on, where number 135 has this
//! meaning; before it the menus stay light.

use std::ffi::c_void;
use std::sync::OnceLock;

use windows_sys::Win32::Foundation::{ERROR_SUCCESS, HMODULE, HWND};
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::Win32::System::Registry::{
    HKEY_CURRENT_USER, RRF_RT_REG_BINARY, RRF_RT_REG_DWORD, RegGetValueW,
};
use windows_sys::Win32::UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SPI_GETHIGHCONTRAST, SPI_SETHIGHCONTRAST, SystemParametersInfoW,
};

use crate::bridge::win32::wide;
use crate::tray::look::{self, Look};

/// `SetPreferredAppMode`: AllowDark follows the choice for apps; light
/// stays light.
const ALLOW_DARK: i32 = 1;

type SetPreferredAppMode = unsafe extern "system" fn(mode: i32) -> i32;
type AllowDarkModeForWindow = unsafe extern "system" fn(window: HWND, allow: bool) -> bool;
type NoArguments = unsafe extern "system" fn();
type SetWindowTheme =
    unsafe extern "system" fn(window: HWND, app_name: *const u16, id_list: *const u16) -> i32;
type DwmSetWindowAttribute =
    unsafe extern "system" fn(window: HWND, attribute: u32, value: *const c_void, size: u32) -> i32;

/// What this Windows has, looked up once.
struct System {
    build: u32,
    set_window_theme: Option<SetWindowTheme>,
    dwm_set_window_attribute: Option<DwmSetWindowAttribute>,
    /// The functions of the dark menus, all of them or none.
    menus: Option<DarkMenus>,
}

struct DarkMenus {
    set_preferred_app_mode: SetPreferredAppMode,
    allow_dark_mode_for_window: AllowDarkModeForWindow,
    refresh_immersive_color_policy_state: NoArguments,
    flush_menu_themes: NoArguments,
}

fn system() -> &'static System {
    static SYSTEM: OnceLock<System> = OnceLock::new();
    SYSTEM.get_or_init(|| {
        let build = build();
        let uxtheme = load("uxtheme.dll");
        let dwmapi = load("dwmapi.dll");
        // SAFETY: each type is the signature of the function of that name.
        unsafe {
            System {
                build,
                set_window_theme: function(uxtheme, Name::Text(c"SetWindowTheme")),
                dwm_set_window_attribute: function(dwmapi, Name::Text(c"DwmSetWindowAttribute")),
                menus: if build >= look::DARK_MENUS_FROM_BUILD {
                    dark_menus(uxtheme)
                } else {
                    None
                },
            }
        }
    })
}

/// The functions of the dark menus, by their numbers.
///
/// # Safety
///
/// `uxtheme` is uxtheme.dll of build 18362 or later, where the numbers have
/// these signatures.
unsafe fn dark_menus(uxtheme: HMODULE) -> Option<DarkMenus> {
    // SAFETY: the signatures of these numbers from build 18362 on.
    unsafe {
        Some(DarkMenus {
            set_preferred_app_mode: function(uxtheme, Name::Number(135))?,
            allow_dark_mode_for_window: function(uxtheme, Name::Number(133))?,
            refresh_immersive_color_policy_state: function(uxtheme, Name::Number(104))?,
            flush_menu_themes: function(uxtheme, Name::Number(136))?,
        })
    }
}

/// The build number of Windows, as Windows gives it to a program that
/// declares it supports it (the manifest). 0: unknown.
fn build() -> u32 {
    use windows_sys::Wdk::System::SystemServices::RtlGetVersion;
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;

    let mut version = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..OSVERSIONINFOW::default()
    };
    // SAFETY: `version` is a valid OSVERSIONINFOW with its size set.
    if unsafe { RtlGetVersion(&mut version) } != 0 {
        return 0;
    }
    version.dwBuildNumber
}

/// A library of the system folder; null when it is not there.
fn load(name: &str) -> HMODULE {
    let name = wide(name);
    // SAFETY: the name is a NUL-terminated UTF-16 string; only the system
    // folder is searched. The library stays loaded for the process.
    unsafe {
        LoadLibraryExW(
            name.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    }
}

enum Name {
    Number(u16),
    Text(&'static std::ffi::CStr),
}

/// A function of `library`, as the type `F`.
///
/// # Safety
///
/// `F` must be the type of that function.
unsafe fn function<F: Copy>(library: HMODULE, name: Name) -> Option<F> {
    if library.is_null() {
        return None;
    }
    let name = match name {
        // A number takes the place of the name.
        Name::Number(number) => usize::from(number) as *const u8,
        Name::Text(text) => text.as_ptr().cast(),
    };
    // SAFETY: the library is loaded; the name is a number or a C string.
    let found = unsafe { GetProcAddress(library, name) }?;
    // SAFETY: the caller gives the type of the function; both are pointers
    // to a function.
    Some(unsafe { std::mem::transmute_copy::<unsafe extern "system" fn() -> isize, F>(&found) })
}

/// The look that the person chose.
pub(super) fn current() -> Look {
    // The look tests show either theme without a change to the person's
    // choice: ARCHESTRA_LOOK_THEME=light or dark.
    #[cfg(test)]
    if let Ok(theme) = std::env::var("ARCHESTRA_LOOK_THEME") {
        return Look::choose(Some(u32::from(theme == "light")), false);
    }
    Look::choose(apps_use_light_theme(), high_contrast())
}

/// The taskbar, with the notification area and the notifications, is dark:
/// the person's choice for Windows itself, which is not the one for apps.
/// High contrast is not dark: its colours are its own.
pub(super) fn taskbar_is_dark() -> bool {
    personalize("SystemUsesLightTheme") == Some(0) && !high_contrast()
}

/// The choice of light or dark for apps. `None`: not set.
fn apps_use_light_theme() -> Option<u32> {
    personalize("AppsUseLightTheme")
}

/// A choice of light (1) or dark (0) of the person. `None`: not set.
fn personalize(name: &str) -> Option<u32> {
    dword(
        r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        name,
    )
}

/// A number that the person's part of the registry keeps under `key`.
/// `None`: not set.
fn dword(key: &str, name: &str) -> Option<u32> {
    let key = wide(key);
    let name = wide(name);
    let mut value = 0u32;
    let mut size = size_of::<u32>() as u32;
    // SAFETY: the strings are NUL-terminated; `value` has room for a DWORD
    // of `size` bytes.
    let read = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&raw mut value).cast(),
            &mut size,
        )
    };
    (read == ERROR_SUCCESS).then_some(value)
}

fn high_contrast() -> bool {
    let mut contrast = HIGHCONTRASTW {
        cbSize: size_of::<HIGHCONTRASTW>() as u32,
        ..HIGHCONTRASTW::default()
    };
    // SAFETY: `contrast` is a valid HIGHCONTRASTW of the size given.
    let read = unsafe {
        SystemParametersInfoW(
            SPI_GETHIGHCONTRAST,
            contrast.cbSize,
            (&raw mut contrast).cast(),
            0,
        )
    };
    read != 0 && contrast.dwFlags & HCF_HIGHCONTRASTON != 0
}

/// At the start of the tray icon, before a menu opens: its menus follow
/// the choice for apps. `owner` is the window of the menus.
pub(super) fn follow_in_menus(owner: HWND) {
    let Some(menus) = &system().menus else {
        return;
    };
    // SAFETY: functions of uxtheme.dll of this build, with their arguments.
    unsafe {
        (menus.set_preferred_app_mode)(ALLOW_DARK);
        (menus.allow_dark_mode_for_window)(owner, true);
        (menus.refresh_immersive_color_policy_state)();
        (menus.flush_menu_themes)();
    }
}

/// `WM_SETTINGCHANGE` says that the choice of light or dark or high
/// contrast changed.
pub(super) fn is_look_change(wparam: usize, lparam: isize) -> bool {
    wparam == SPI_SETHIGHCONTRAST as usize || names(lparam, "ImmersiveColorSet")
}

/// After a change of the look: the next menu takes it.
pub(super) fn refresh_menus() {
    if let Some(menus) = &system().menus {
        // SAFETY: functions of uxtheme.dll of this build, no arguments.
        unsafe {
            (menus.refresh_immersive_color_policy_state)();
            (menus.flush_menu_themes)();
        }
    }
}

/// The text that `lparam` of `WM_SETTINGCHANGE` points to is `name`.
fn names(lparam: isize, name: &str) -> bool {
    let text = lparam as *const u16;
    if text.is_null() {
        return false;
    }
    let name: Vec<u16> = name.encode_utf16().collect();
    // SAFETY: Windows gives a NUL-terminated string; the reading stops at
    // its NUL or one character past the length of `name`.
    let given: Vec<u16> = (0..=name.len())
        .map(|index| unsafe { *text.add(index) })
        .take_while(|unit| *unit != 0)
        .collect();
    given == name
}

/// What `DwmSetWindowAttribute` takes for "the colour of the system".
const DWMWA_COLOR_DEFAULT: u32 = 0xffff_ffff;

/// The title bar of `window`: dark in the dark look. On Windows 11 it has
/// the colour of the dialog there, so that the title bar and the text are
/// one area, as in the windows of Windows 11 itself; in every other case it
/// has the colour of the system ([`look::caption_colour`]).
pub(super) fn title_bar(window: HWND, look: Look) {
    let system = system();
    let Some(set) = system.dwm_set_window_attribute else {
        return;
    };
    if let Some(attribute) = look::dark_title_bar_attribute(system.build) {
        let value: i32 = look.is_dark().into();
        // SAFETY: a window of ours; the attribute takes a BOOL of its size.
        unsafe {
            set(
                window,
                attribute,
                (&raw const value).cast(),
                size_of::<i32>() as u32,
            )
        };
    }
    if let Some(attribute) = look::caption_colour_attribute(system.build) {
        let value: u32 = look::caption_colour(look, accent_on_title_bars())
            .map_or(DWMWA_COLOR_DEFAULT, super::colour);
        // SAFETY: a window of ours; the attribute takes a COLORREF of its
        // size.
        unsafe {
            set(
                window,
                attribute,
                (&raw const value).cast(),
                size_of::<u32>() as u32,
            )
        };
    }
}

/// The person shows the accent colour on title bars and window borders.
fn accent_on_title_bars() -> bool {
    dword(r"Software\Microsoft\Windows\DWM", "ColorPrevalence") == Some(1)
}

/// The accent colour of the person for the background of `look`: of the
/// palette that Windows keeps for it, else the one of Windows as installed.
pub(super) fn accent(look: Look) -> look::Paint {
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Explorer\Accent");
    let name = wide("AccentPalette");
    let mut palette = [0u8; 32];
    let mut size = palette.len() as u32;
    // SAFETY: the strings are NUL-terminated; `palette` has room for `size`
    // bytes. A value that is longer is an error, and no palette.
    let read = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_BINARY,
            std::ptr::null_mut(),
            palette.as_mut_ptr().cast(),
            &mut size,
        )
    };
    let palette = if read == ERROR_SUCCESS {
        &palette[..(size as usize).min(palette.len())]
    } else {
        &[]
    };
    look::accent(look, palette).unwrap_or_else(|| look::default_accent(look))
}

/// The theme of a button or of the box of the details: the dark one of
/// Explorer in the dark look, else the one of the system.
pub(super) fn control(control: HWND, dark: bool) {
    themed(control, dark, "DarkMode_Explorer");
}

/// The theme of a box with a list that drops down: in the dark look the
/// one of the dialogs that open files.
pub(super) fn combo_box(control: HWND, dark: bool) {
    if !control.is_null() {
        themed(control, dark, "DarkMode_CFD");
    }
}

/// A bar of progress in the dark look: no theme, so that it takes the
/// colours its owner gives it; else the theme of the system.
pub(super) fn progress_bar(control: HWND, dark: bool) {
    let Some(set) = system().set_window_theme else {
        return;
    };
    if control.is_null() {
        return;
    }
    let none = wide(" ");
    let name = if dark {
        none.as_ptr()
    } else {
        std::ptr::null()
    };
    // SAFETY: a control of ours; the names are NUL-terminated or null.
    unsafe { set(control, name, name) };
}

/// The theme of a list and of its header: in the dark look the one of the
/// item views of Explorer.
pub(super) fn items_view(control: HWND, dark: bool) {
    if !control.is_null() {
        themed(control, dark, "DarkMode_ItemsView");
    }
}

fn themed(control: HWND, dark: bool, dark_name: &str) {
    let Some(set) = system().set_window_theme else {
        return;
    };
    let dark_theme = wide(dark_name);
    let name = if dark {
        dark_theme.as_ptr()
    } else {
        // Null: back to the theme of the system.
        std::ptr::null()
    };
    // SAFETY: a control of ours; the name is NUL-terminated or null.
    unsafe { set(control, name, std::ptr::null()) };
}
