// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
/*
 * why: --foreign-wm (PoC-1): another window manager (marco) owns the windows
 * and muffin has no MetaWindow model. This module turns the Meta.ForeignWindow
 * EWMH proxies (muffin src/x11/meta-foreign-window-x11.c) into objects shaped
 * like Meta.Window and overrides the entry points the shell reads on
 * global.display: get_tab_list(), get_focus_window() and the focus_window
 * property. Everything else in the shell keeps using the existing code paths.
 *
 * Still missing (deliberately): window icons, window actors / previews,
 * workspace switching of foreign windows, tiling.
 */

const Meta = imports.gi.Meta;

var ForeignWindow = class ForeignWindow {
    constructor(mw) {
        this._mw = mw;
    }

    get_xwindow() { return this._mw.get_xwindow(); }
    get_id() { return this._mw.get_xwindow(); }
    get_stable_sequence() { return this._mw.get_xwindow(); }
    get_title() { return this._mw.get_title() || ''; }
    get_wm_class() { return this._mw.get_wm_class() || ''; }
    get_pid() { return this._mw.get_pid(); }
    get_window_type() { return this._mw.get_window_type(); }
    is_skip_taskbar() { return this._mw.is_skip_taskbar(); }
    is_on_all_workspaces() { return this._mw.is_on_all_workspaces(); }
    get_desktop() { return this._mw.get_desktop(); }
    is_minimized() { return this._mw.is_minimized(); }
    is_maximized() { return this._mw.is_maximized(); }

    get_maximized() {
        // why: shell code expects MetaMaximizeFlags bits; EWMH only tells us
        // "maximized vert and/or horz" - both is the honest mapping here.
        return this._mw.is_maximized() ? Meta.MaximizeFlags.BOTH : 0;
    }

    get_compositor_private() { return null; }

    get_workspace() {
        let idx = this._mw.get_desktop();
        if (idx < 0)
            idx = global.workspace_manager.get_active_workspace_index();
        return global.workspace_manager.get_workspace_by_index(idx);
    }

    get_frame_rect() {
        let r = this._mw.get_frame_rect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
    }

    get_monitor() {
        let r = this.get_frame_rect();
        let cx = r.x + Math.floor(r.width / 2);
        let cy = r.y + Math.floor(r.height / 2);
        let n = global.display.get_n_monitors();
        for (let i = 0; i < n; i++) {
            let g = global.display.get_monitor_geometry(i);
            if (cx >= g.x && cx < g.x + g.width &&
                cy >= g.y && cy < g.y + g.height)
                return i;
        }
        return global.display.get_current_monitor();
    }

    // why: applets (active-window) treat windows as GObjects and connect to
    // notify::title / unmanaged. Map the first to the proxy's own signal;
    // 'unmanaged' has no equivalent (removal comes via the display's
    // foreign-windows-changed), so that one is a no-op id.
    connect(signal, callback) {
        if (signal === 'notify::title')
            return this._mw.connect('notify::title', callback);
        if (signal === 'unmanaged')
            return 0;
        return 0;
    }

    disconnect(id) {
        if (id > 0) {
            try {
                this._mw.disconnect(id);
            } catch (e) {
                // proxy already gone
            }
        }
    }

    activate(timestamp) {
        this._mw.activate(timestamp || 0);
    }

    minimize() { this._mw.minimize(); }
    unminimize() { this._mw.unminimize(); }
    close() { this._mw.close(); }
    delete(timestamp) { this._mw.close(); }
};

var _display = null;
var _windows = [];          // ForeignWindow, bottom to top
var _byXid = new Map();
var _focusWindow = null;

function _facadeFor(mw) {
    let xid = mw.get_xwindow();
    let fw = _byXid.get(xid);
    if (!fw || fw._mw !== mw) {
        fw = new ForeignWindow(mw);
        _byXid.set(xid, fw);
    }
    return fw;
}

function _syncFocus() {
    let mw = _display.get_foreign_active_window();
    let next = mw ? _facadeFor(mw) : null;
    if (next === _focusWindow)
        return;
    _focusWindow = next;
    // why: notify() emits the real notify::focus-window with the property's
    // pspec, so every existing handler in the shell keeps working.
    _display.notify('focus-window');
}

function _syncWindows() {
    let mws = _display.get_foreign_windows();
    let seen = new Set();
    let list = [];

    for (let mw of mws) {
        list.push(_facadeFor(mw));
        seen.add(mw.get_xwindow());
    }

    _windows = list;

    for (let xid of Array.from(_byXid.keys())) {
        if (!seen.has(xid))
            _byXid.delete(xid);
    }

    if (_focusWindow && !seen.has(_focusWindow.get_xwindow()))
        _syncFocus();
}

function _isInteresting(win) {
    // why: mirrors the useful half of Main.isInteresting()'s contract without
    // touching Cinnamon.WindowTracker (it wants real MetaWindows) - skip
    // taskbar windows are not listed, everything else is.
    return !win.is_skip_taskbar();
}

var ForeignWindows = class ForeignWindows {
    static init() {
        if (_display)
            return;

        _display = global.display;

        // why: shadow the inherited GI property getter on this one instance
        Object.defineProperty(_display, 'focus_window', {
            configurable: true,
            get: () => _focusWindow,
        });

        _display.get_tab_list = function(tab_list, workspace) {
            // why: PoC-1 has no foreign workspace filter yet - all foreign
            // windows, in stacking order bottom to top (like NORMAL_ALL).
            return _windows.filter(_isInteresting);
        };

        _display.get_focus_window = function() { return _focusWindow; };

        _display.connect('foreign-windows-changed', () => _syncWindows());
        _display.connect('foreign-active-window-changed', () => _syncFocus());
        _display.connect('foreign-current-workspace-changed', () => {
            // nothing listens yet; PoC: just make the change observable
            global.workspace_manager.emit('notify::n-workspaces');
        });

        _syncWindows();
        _syncFocus();

        // why: Main.getTabList() calls into Cinnamon.WindowTracker with the
        // window object (C wants a real MetaWindow). In foreign mode the list
        // comes straight from the adapters above instead.
        let Main = imports.ui.main;
        Main.getTabList = function(workspaceOpt) {
            return _windows.filter(_isInteresting);
        };
    }
};
