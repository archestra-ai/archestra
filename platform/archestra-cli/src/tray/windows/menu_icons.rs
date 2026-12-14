//! The logos of the apps in the menu: a bitmap for the line of each app,
//! at the size of the small icon for the scale of the screen where the menu
//! opens.
//!
//! A menu draws the bitmap of an item (`MENUITEMINFOW.hbmpItem`) with its
//! alpha when it is a 32-bit bitmap whose colours are multiplied by the
//! alpha: the round corners of a tile show the menu behind them, light or
//! dark. `DestroyMenu` does not delete the bitmap of an item, so
//! [`MenuIcons`] keeps the bitmaps of one menu and deletes them when it is
//! dropped, after the menu.

use std::ffi::c_void;

use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateDIBSection, DIB_RGB_COLORS, DeleteObject, HBITMAP,
    MONITOR_DEFAULTTONEAREST, MonitorFromPoint,
};
use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, GetSystemMetricsForDpi, MDT_EFFECTIVE_DPI};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetMenuItemCount, HMENU, MENUINFO, MENUITEMINFOW, MIIM_BITMAP, MIM_STYLE, MNS_CHECKORBMP,
    SM_CXSMICON, SetMenuInfo, SetMenuItemInfoW,
};

use crate::tray::app_icons::{self, Logo};

/// The bitmaps of the logos of one menu, its submenus included.
pub(super) struct MenuIcons {
    /// The size of the small icon at the scale of the screen of the menu,
    /// in pixels.
    size: u32,
    bitmaps: Vec<HBITMAP>,
}

impl MenuIcons {
    /// For a menu that opens at `point`: the scale is the one of the screen
    /// with that point, else `dpi`.
    pub(super) fn at(point: POINT, dpi: u32) -> Self {
        let (mut across, mut down) = (0u32, 0u32);
        // SAFETY: plain calls; the two numbers are valid for the call. A
        // failure leaves them 0.
        let size = unsafe {
            let monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
            let found = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut across, &mut down);
            let dpi = if found == 0 && across != 0 {
                across
            } else {
                dpi
            };
            GetSystemMetricsForDpi(SM_CXSMICON, dpi)
        };
        Self {
            size: size.max(1) as u32,
            bitmaps: Vec::new(),
        }
    }

    /// Puts the logo of `app` before the label of the last item of `menu`;
    /// `dimmed` for a greyed line. An app with no logo, or a bitmap that
    /// cannot be made, leaves the line as it is.
    pub(super) fn set_on_last(&mut self, menu: HMENU, app: &str, dimmed: bool) {
        let Some(logo) = app_icons::logo(app, self.size) else {
            return;
        };
        let logo = logo.fitted(self.size);
        let logo = if dimmed { logo.dimmed() } else { logo };
        let Some(bitmap) = bitmap(&logo) else {
            return;
        };
        self.bitmaps.push(bitmap);
        let item = MENUITEMINFOW {
            cbSize: size_of::<MENUITEMINFOW>() as u32,
            fMask: MIIM_BITMAP,
            hbmpItem: bitmap,
            ..MENUITEMINFOW::default()
        };
        // The logos go in the column of the check marks, as in the menus of
        // Explorer: a line with a logo has no check mark, and the labels of
        // the menu stay on one left edge.
        let style = MENUINFO {
            cbSize: size_of::<MENUINFO>() as u32,
            fMask: MIM_STYLE,
            dwStyle: MNS_CHECKORBMP,
            ..MENUINFO::default()
        };
        // SAFETY: the menu is valid and has an item; the structures are
        // valid for the calls, with their sizes set. The menu keeps the
        // handle of the bitmap, which lives until `drop`.
        unsafe {
            let last = GetMenuItemCount(menu) - 1;
            if last >= 0 {
                SetMenuItemInfoW(menu, last as u32, 1, &item);
                SetMenuInfo(menu, &style);
            }
        }
    }
}

impl Drop for MenuIcons {
    fn drop(&mut self) {
        for bitmap in self.bitmaps.drain(..) {
            // SAFETY: a bitmap that this made, of a menu that is gone.
            unsafe { DeleteObject(bitmap) };
        }
    }
}

/// A 32-bit bitmap with the pixels of `logo`. `None`: it could not be made.
fn bitmap(logo: &Logo) -> Option<HBITMAP> {
    let side = i32::try_from(logo.size).ok()?;
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: side,
            // More than 0: the rows go from the bottom up.
            biHeight: side,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..BITMAPINFOHEADER::default()
        },
        ..BITMAPINFO::default()
    };
    let pixels = logo.premultiplied_bgra();
    let mut bits: *mut c_void = std::ptr::null_mut();
    // SAFETY: `info` describes a bitmap of `side` × `side` pixels of 4
    // bytes, which is the length of `pixels`; Windows gives the memory of
    // the bitmap in `bits`, of that length, and it lives as long as the
    // bitmap.
    unsafe {
        let bitmap = CreateDIBSection(
            std::ptr::null_mut(),
            &info,
            DIB_RGB_COLORS,
            &mut bits,
            std::ptr::null_mut(),
            0,
        );
        if bitmap.is_null() || bits.is_null() {
            return None;
        }
        std::ptr::copy_nonoverlapping(pixels.as_ptr(), bits.cast::<u8>(), pixels.len());
        Some(bitmap)
    }
}
