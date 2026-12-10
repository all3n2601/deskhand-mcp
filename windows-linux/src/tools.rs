//! Tool schemas, kept byte-compatible with the macOS Swift server's `toolDefs`.
//!
//! A model that learned the tools on one platform must not have to relearn them
//! on another, so the names, argument shapes and descriptions are deliberately
//! identical. Behavioural differences belong in the tool text, not the schema.

use serde_json::{Value, json};

/// Host settings pass `COMPUTER_USE_BROWSER=0` when browser control is off.
/// `name` is the tunable without its prefix (`BROWSER`); an embedder's
/// `envPrefix` is read first (see identity.rs).
pub fn env_flag_disabled(name: &str) -> bool {
    match crate::identity::env_var(name).ok_or(()) {
        Ok(raw) => {
            let trimmed = raw.trim().to_ascii_lowercase();
            matches!(trimmed.as_str(), "0" | "false" | "off" | "no")
        }
        Err(_) => false,
    }
}

pub fn browser_control_enabled() -> bool {
    !env_flag_disabled("BROWSER")
}

/// Returned in the `initialize` result; identical in the Swift server.
pub const SERVER_INSTRUCTIONS: &str = "Deskhand operates this computer's desktop apps and, through the browser_* tools, the user's signed-in Chrome. For ordinary web form fields, use browser_form_snapshot then browser_fill with that snapshot_id; browser_fill replaces independent values, including a contenteditable editor, verifies them, and does not submit. If the page locks or replaces that editor after the text arrives, the result says so. For an inspectable same-origin frame, call browser_frames and pass that frame_id to browser_form_snapshot and browser_fill; cross-origin, opaque, and closed-shadow frames stay unsupported, and file upload inside a frame is unsupported. browser_snapshot and browser_read remain for general page structure; browser_type still only inserts into the focused control and is not a verified batch fill. Prefer browser_upload_file for known attachments; attachment_unverified means inspect before retrying. Native file_picker_state/file_picker_choose are macOS recovery only. Agent-created tabs close on provider disconnect; adopted tabs are released. For native apps, look, act, verify: call list_apps to find the app, use open_app with activate omitted when it is not running, then get_app_state (narrow it with query) before acting, and act on element ids such as e12 rather than screen coordinates. Ids belong to one snapshot, so call get_app_state again after the UI changes. Use structured state to verify results; use screenshot only for content the tree cannot describe, and zoom to read small text. Where the platform allows, input is delivered to the target app in the background and the agent has its own pointer, so the user can keep working; call activate_app only when a keystroke needs keyboard focus. For web pages prefer the browser_* tools, which work in the agent's own tab group, and release any tab adopted with browser_use_tab when done. For concurrent tasks sharing this MCP server, pass a distinct session_id on every browser call for each task; keep it stable, including cleanup. Separate sessions share website logins and cookies. Desktop apps and clipboard are not session-isolated. Pass return_state on an action to get current state back in the same call. Use run_steps for several actions you already know, like click, type, press return: one call, stopping at the first that fails. For delayed browser UI, use wait_for_selector with return_state and inspect readiness; a loaded tab is not SPA readiness. A timeout does not undo the action: re-observe with browser_snapshot and the same wait before repeating a non-idempotent action. Use browser_read to read a page's text. Never ask for, or type, a password or code yourself: browser_request_credentials lets the user enter it without you seeing it. If an action returns foreground_required, background-only mode refused an interfering fallback; do not work around it or activate the target another way. The user's Computer Use policy can block apps and sites or require their approval; when a call says so, do not work around it. Ask the user before anything irreversible, such as sending, deleting, purchasing or submitting forms on their behalf.";

/// Tools only the macOS server implements. The schemas stay in `all_tool_defs`
/// so the parity check can compare them with the Swift ones, but this server
/// does not advertise them: a model should not be offered a tool that can only
/// answer `unsupported`. A direct call still gets that answer.
pub const MACOS_ONLY_TOOLS: [&str; 4] = [
    "manage_window",
    "menu_action",
    "file_picker_state",
    "file_picker_choose",
];

pub fn tool_defs() -> Value {
    let Value::Array(defs) = all_tool_defs() else {
        unreachable!("tool defs are an array literal");
    };
    let browser = browser_control_enabled();
    Value::Array(
        defs.into_iter()
            .filter(|tool| {
                let name = tool.get("name").and_then(Value::as_str);
                !name.is_some_and(|name| MACOS_ONLY_TOOLS.contains(&name))
                    && (browser || name.is_none_or(|name| !name.starts_with("browser_")))
            })
            .map(|mut tool| {
                // Newer protocol revisions read a top-level title; older clients
                // read annotations.title. Derive one from the other so they
                // cannot drift.
                if let Some(title) = tool.pointer("/annotations/title").cloned() {
                    tool["title"] = title;
                }
                tool
            })
            .collect(),
    )
}

fn all_tool_defs() -> Value {
    json!([
        {
            "name": "list_apps",
            "description": "List running applications with their bundle id, pid, window count, and which one is frontmost. Call it first to learn the exact `app` value that get_app_state, screenshot and activate_app accept. One app can have several running instances and only some own windows, so prefer the instance that has windows. Instances that share a name each show their main window title, and a closing note lists their pids: pass the pid to choose one. Read-only: no window or input is touched.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            },
            "annotations": {
                "title": "List running apps",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "open_app",
            "description": "Launch an installed application, in the background by default so the user's foreground app keeps focus. Pass an app name, bundle id, or executable/app path. If it is already running, the call returns its pid without changing focus. Set activate only when the task truly requires the app in front; background-only mode refuses that option. Follow with get_app_state after the app finishes launching. The structured result outcome is opened, already_running, foreground_required, policy_blocked, or not_found. A name that matches several apps is listed and not launched. wait_for_window_ms reports whether a window appeared.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "Installed app name, desktop/bundle id, or executable/app path"
                    },
                    "activate": {
                        "type": "boolean",
                        "description": "Also bring the app to the foreground (default false). This interrupts the user's current app and is refused in background-only mode.",
                        "default": false
                    },
                    "wait_for_window_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 30000,
                        "description": "After a successful open, wait up to this many milliseconds for a window (0 checks once, maximum 30000). The result then says whether one appeared. Omit it to skip the check."
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Open app",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "get_app_state",
            "description": "Read an app's accessibility tree as an indented outline in which interactive elements carry ids like [e12] that click, type_text, set_value, scroll, hover and select_text accept. Use it instead of screenshot whenever you intend to act: it is far cheaper in tokens and gives exact targets. Call it before interacting and again after the UI changes, because ids are per-snapshot. Each id is rechecked before an action: one whose element is gone or has changed fails instead of acting on something else. The outline lists what is on screen: rows of long lists and content scrolled out of view are skipped (scroll, or pass offscreen), and while a dialog, sheet or popover blocks a window only its controls are listed. When an app exposes little to accessibility, its on-screen text is read with OCR and listed with ids too. Read-only; it does not change focus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps, or \"frontmost\" for the app the user is looking at"
                    },
                    "max_depth": {
                        "type": "integer",
                        "description": "Maximum nesting depth to descend (default 18). Lower it for a quick overview of a large window."
                    },
                    "max_elements": {
                        "type": "integer",
                        "description": "Maximum elements to emit before the outline is truncated (default 800). With `query`, the maximum matches to list instead: a query searches past this cap. Prefer `query` over raising this."
                    },
                    "query": {
                        "type": "string",
                        "description": "Only list elements whose role, label or value contains this text (case-insensitive; a line break in the text matches a space). Ids stay valid. It searches each element's full text, not just what the outline prints, and the whole outline, not just the first max_elements elements, and says when the read stopped early. Long text is shown as an excerpt around the match; read_text reads all of it. Use it instead of raising max_elements when you know what you are looking for."
                    },
                    "offscreen": {
                        "type": "boolean",
                        "description": "Also list elements scrolled out of view, such as every row of a long list (default false). Prefer scrolling or `query`: this can make the outline far larger."
                    },
                    "ocr": {
                        "type": "string",
                        "enum": ["auto", "always", "never"],
                        "description": "Read on-screen text with OCR and list it with ids that click, hover, right_click and drag accept: auto (default) only when the app exposes no labelled controls to accessibility, always, or never. macOS and Windows; macOS needs Screen Recording permission."
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Read accessibility tree",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "click",
            "description": "Click an element by element_id (preferred: it uses the accessibility press action, so it works even when the element is scrolled out of view) or at absolute screen coordinates taken from a screenshot or zoom. Pass element_id or x and y, not both. Use browser_click for pages in the agent's Chrome tabs, right_click for context menus, and drag for press-move-release. The click reaches the target app for real and can trigger any action the user could, so read the target with get_app_state first. The agent's own pointer overlay moves to the target. On macOS the user's mouse pointer never moves; on Windows and Linux a target that ignores background input gets real mouse input, which moves the user's pointer, and the result then says via cursor.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Element id from the most recent get_app_state snapshot, e.g. e12. Preferred over coordinates."
                    },
                    "x": {
                        "type": "number",
                        "description": "Screen x coordinate in points, used together with y when no element_id is given"
                    },
                    "y": {
                        "type": "number",
                        "description": "Screen y coordinate in points, used together with x when no element_id is given"
                    },
                    "click_count": {
                        "type": "integer",
                        "description": "1 for a single click (default), 2 for a double-click"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                }
            },
            "annotations": {
                "title": "Click",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "type_text",
            "description": "Type literal text as keystrokes into the field that currently has focus, optionally focusing element_id first. Use it for short entries and for fields that reject set_value; use set_value to replace a long value in one step, and press_key for shortcuts or keys such as return and tab. Text is inserted at the caret without clearing what is already there. On macOS, line breaks and tabs in text are inserted as text, never pressed as Return or Tab; on Windows and Linux they can still arrive as those keys. Use press_key to submit or to move focus. It does not take over the user's keyboard: on macOS and Windows the text goes to the app you are working in, not the window the user is typing in, so do not call activate_app first. Typing into password fields is refused by default (see COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Exact text to type, character by character"
                    },
                    "element_id": {
                        "type": "string",
                        "description": "Element to focus before typing, from get_app_state. Omit to type into whatever currently has focus."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                },
                "required": ["text"]
            },
            "annotations": {
                "title": "Type text",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "press_key",
            "description": "Press one named key, optionally with modifiers held, e.g. key='s' modifiers=['cmd'] to save or key='return' to submit. Use it for shortcuts and navigation keys; use type_text for literal text and browser_press_key inside the agent's Chrome tabs. The key goes to the app you are working in (the one you last clicked or focused); on macOS and Windows the user can keep typing elsewhere meanwhile, so call activate_app only when nothing has targeted the app yet. Shortcuts can close windows or delete content, so confirm the target before pressing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "key": {
                        "type": "string",
                        "description": "Key name: a single character such as 's' or '/' (resolved through the current keyboard layout), or a named key: return, tab, escape, space, delete, backspace, forwarddelete, up, down, left, right, home, end, pageup, pagedown, insert, f1 to f20, punctuation names (minus, equal, leftbracket, rightbracket, backslash, semicolon, quote, comma, period, slash, grave), numpad0 to numpad9, numpadadd, numpadsubtract, numpadmultiply, numpaddivide, numpaddecimal, numpadenter"
                    },
                    "modifiers": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        },
                        "description": "Modifier keys to hold while pressing: any of cmd, shift, alt, ctrl, fn. cmd maps to the Windows/Super key off macOS."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                },
                "required": ["key"]
            },
            "annotations": {
                "title": "Press key",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "scroll",
            "description": "Scroll up, down, left or right by a number of lines, over element_id when given so the right pane scrolls. Use it to bring off-screen content into view before get_app_state or screenshot. It only scrolls; nothing is clicked or selected. On macOS it scrolls the target app in the background without moving the user's pointer. On Windows and Linux, without element_id it scrolls whatever is under the user's pointer, and an element with no background route gets the real pointer moved onto it (the result then says via cursor).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "direction": {
                        "type": "string",
                        "enum": ["up", "down", "left", "right"],
                        "description": "Scroll direction (default down)"
                    },
                    "amount": {
                        "type": "integer",
                        "description": "Number of scroll lines, 1 to 100 (default 5)"
                    },
                    "element_id": {
                        "type": "string",
                        "description": "Element to scroll, from get_app_state; the nearest scrollable area around it moves. Omit to scroll the last inspected app (macOS) or whatever is under the pointer (Windows, Linux)."
                    },
                    "x": {
                        "type": "number",
                        "description": "Screen x to scroll over. Remote control only: the pointer moves there first. Ignored otherwise."
                    },
                    "y": {
                        "type": "number",
                        "description": "Screen y to scroll over. Remote control only: the pointer moves there first. Ignored otherwise."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                }
            },
            "annotations": {
                "title": "Scroll",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "activate_app",
            "description": "Bring an app's windows to the foreground and give it keyboard focus. type_text, press_key and element-id actions such as click and set_value do not need it; use it only when the app itself must be in front. Side effect: the window the user was working in loses focus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps"
                    },
                    "window_id": {
                        "type": "integer",
                        "description": "Windows only: bring this one window forward instead of the app's frontmost window, for an app with several windows such as Chrome. Use the window_id from a get_app_state window line; it must belong to app. The result names the window in front afterwards."
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Activate app",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "screenshot",
            "description": "Capture an app's largest window, or a whole display, as an image. The result text states the capture's screen origin and pixels-per-point so an image pixel can be converted into click or hover coordinates. Prefer get_app_state for interaction, which is cheaper and returns clickable element ids; use screenshot to verify an outcome or to see content the accessibility tree cannot describe (canvas, video, custom drawing), and zoom to read small text. Read-only; the captured window is not raised or focused.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps. Captures that app's largest window. Provide either app or display, or \"frontmost\" for the app the user is looking at"
                    },
                    "display": {
                        "type": "integer",
                        "description": "0-based display index from list_displays. Captures the whole display instead of an app window."
                    },
                    "max_width": {
                        "type": "integer",
                        "description": "Downscale the image to this width in pixels (default 1400). Lower it to save tokens."
                    },
                    "format": {
                        "type": "string",
                        "enum": ["png", "jpeg"],
                        "description": "Image encoding (default png). Use jpeg for live remote viewing."
                    },
                    "quality": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "JPEG quality from 1 to 100 (default 55). Ignored for png. Raise it when small text must stay sharp."
                    }
                }
            },
            "annotations": {
                "title": "Screenshot",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "list_displays",
            "description": "List every attached display with its index, resolution and position, for use with screenshot(display: N) and for interpreting screen coordinates on multi-monitor setups. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            },
            "annotations": {
                "title": "List displays",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "right_click",
            "description": "Right-click (secondary click) an element or screen position to open its context menu. Follow with get_app_state to read the menu items, then click one. Use click for normal activation. Pass element_id or x and y, not both. The user's pointer is treated as for click.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Element id from the most recent get_app_state snapshot, e.g. e12"
                    },
                    "x": {
                        "type": "number",
                        "description": "Screen x coordinate in points, used together with y when no element_id is given"
                    },
                    "y": {
                        "type": "number",
                        "description": "Screen y coordinate in points, used together with x when no element_id is given"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                }
            },
            "annotations": {
                "title": "Right-click",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "drag",
            "description": "Press at one point, move, and release at another to drag and drop, move a slider, or select a range. Give each end as an element id or as screen coordinates; the two ends may use different forms. A drop can move or reorder items in the app, so verify the result with get_app_state. On macOS a drag must stay inside one app window and never moves the user's pointer; on Windows and Linux most drags use real mouse input, which moves the user's pointer (the result then says via cursor).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "from_element_id": {
                        "type": "string",
                        "description": "Element to start the drag on, from get_app_state"
                    },
                    "to_element_id": {
                        "type": "string",
                        "description": "Element to release on, from get_app_state"
                    },
                    "from_x": {
                        "type": "number",
                        "description": "Screen x to start at, used with from_y when no from_element_id is given"
                    },
                    "from_y": {
                        "type": "number",
                        "description": "Screen y to start at, used with from_x when no from_element_id is given"
                    },
                    "to_x": {
                        "type": "number",
                        "description": "Screen x to release at, used with to_y when no to_element_id is given"
                    },
                    "to_y": {
                        "type": "number",
                        "description": "Screen y to release at, used with to_x when no to_element_id is given"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                }
            },
            "annotations": {
                "title": "Drag",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "set_value",
            "description": "Replace a text field's entire contents in one step through the accessibility API, without keystrokes. Prefer it over type_text for long values or when the field already holds text; fall back to click plus type_text if the field rejects it, which the result reports. The previous value is discarded.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Text field to set, from get_app_state"
                    },
                    "value": {
                        "type": "string",
                        "description": "New complete value for the field"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                },
                "required": ["element_id", "value"]
            },
            "annotations": {
                "title": "Set field value",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "zoom",
            "description": "Capture one region of the screen at full resolution, to read small text, dense tables, file names or tiny controls that a normal screenshot blurs. Give the region as two corners in screen coordinates (the same space click uses); the result text explains how to map pixels in the zoomed image back to screen coordinates. Use screenshot for a whole window and get_app_state when the text is exposed by accessibility. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "x0": {
                        "type": "number",
                        "description": "Left edge, screen coordinates"
                    },
                    "y0": {
                        "type": "number",
                        "description": "Top edge, screen coordinates"
                    },
                    "x1": {
                        "type": "number",
                        "description": "Right edge, screen coordinates"
                    },
                    "y1": {
                        "type": "number",
                        "description": "Bottom edge, screen coordinates"
                    },
                    "max_width": {
                        "type": "integer",
                        "description": "Downscale the zoomed image to this width in pixels (default 1400)"
                    }
                },
                "required": ["x0", "y0", "x1", "y1"]
            },
            "annotations": {
                "title": "Zoom into region",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "hover",
            "description": "Move the agent pointer over an element or screen position without clicking, to reveal hover menus, toolbars, tooltips or drag handles. Follow with get_app_state or screenshot to see what appeared. Use click to activate. Pass element_id or x and y, not both. On macOS the user's own mouse pointer is not moved; on Windows and Linux it may be, and the result then says via cursor.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Element id from the most recent get_app_state snapshot, e.g. e12"
                    },
                    "x": {
                        "type": "number",
                        "description": "Screen x coordinate in points, used together with y when no element_id is given"
                    },
                    "y": {
                        "type": "number",
                        "description": "Screen y coordinate in points, used together with x when no element_id is given"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                }
            },
            "annotations": {
                "title": "Hover",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "wait",
            "description": "Pause before the next action so the UI can catch up: page loads, animations, dialogs opening, apps launching. Follow with get_app_state or screenshot to confirm the new state instead of guessing. Sends no input.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "seconds": {
                        "type": "number",
                        "description": "Seconds to wait (default 1, maximum 30)"
                    }
                }
            },
            "annotations": {
                "title": "Wait",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "run_steps",
            "description": "Run a sequence of actions in one call, in order, stopping at the first step that fails. Each step names another tool and its arguments, and runs exactly as if you had called it: the same app and site rules, element id checks and password-field refusals apply. Use it for steps you already know will follow each other, like click a field, type, press return, after reading the app with get_app_state. Element ids from that snapshot stay valid until a step reads the app again. The result lists every step's outcome; when a step fails, the steps after it do not run and the call reports an error. Put return_state on run_steps, not on a step, to get the state after the last step. At most 20 steps; run_steps cannot contain run_steps.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "steps": {
                        "type": "array",
                        "description": "The actions to run, in order",
                        "items": {
                            "type": "object",
                            "properties": {
                                "tool": {
                                    "type": "string",
                                    "description": "Name of the tool to call, e.g. click, type_text, press_key, wait, browser_click"
                                },
                                "args": {
                                    "type": "object",
                                    "description": "That tool's arguments, as you would pass them to it directly"
                                }
                            },
                            "required": ["tool"]
                        }
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Pass return_state to the last step, so the result ends with the state after it (the app you last read, or the page for a browser step)"
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                },
                "required": ["steps"]
            },
            "annotations": {
                "title": "Run steps",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "select_text",
            "description": "Select a character range inside a text element through the accessibility API, for example to copy part of a value or to replace just that part with type_text. Defaults to selecting from `start` to the end of the value. Use set_value to replace the whole value instead. Only the selection changes; the text is not modified.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Text element to select in, from get_app_state"
                    },
                    "start": {
                        "type": "integer",
                        "description": "Zero-based character offset to start the selection at (default 0)"
                    },
                    "length": {
                        "type": "integer",
                        "description": "Number of characters to select (default: through the end of the value)"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                },
                "required": ["element_id"]
            },
            "annotations": {
                "title": "Select text",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "read_text",
            "description": "Read the full text of a text field, text area or document by element_id from the latest get_app_state, a page at a time. Use it to verify what you typed or to read text the outline shows only an excerpt of. Password fields are refused. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Text field, text area or document from the most recent get_app_state snapshot. Reading it does not change any id."
                    },
                    "offset": {
                        "type": "integer",
                        "description": "Characters to skip before the page starts (default 0), counted the way select_text counts them. A cut-off result names the offset to continue from."
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Maximum characters to return (default 20000, 1 to 200000)"
                    }
                },
                "required": ["element_id"]
            },
            "annotations": {
                "title": "Read text",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "clipboard_read",
            "description": "Read the plain text on the system clipboard, for example after press_key cmd+c (ctrl+c off macOS) copied a selection, or when the user says they copied something for you. Prefer get_app_state, browser_snapshot or screenshot to read what is on screen; use this for text that was deliberately copied. Images and files on the clipboard are reported as no text. Read-only, but the clipboard can hold private data the user copied, such as passwords, so do not repeat it beyond what the task needs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max_chars": {
                        "type": "integer",
                        "description": "Maximum characters to return (default 20000, maximum 200000). Longer text is cut off with a note giving its full length."
                    }
                }
            },
            "annotations": {
                "title": "Read clipboard",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "clipboard_write",
            "description": "Replace the system clipboard with plain text, typically so a long or multi-line value can be pasted with press_key cmd+v (ctrl+v off macOS) where set_value is rejected and type_text would be slow. This tool does not paste anything itself. Side effect: whatever the user had on the clipboard is overwritten and not restored, so tell the user when you use it. Prefer set_value or type_text when they work.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Exact text to place on the clipboard, replacing its current contents"
                    }
                },
                "required": ["text"]
            },
            "annotations": {
                "title": "Write clipboard",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "observe_app",
            "description": "Read an app's accessibility outline and capture its window in one call: get_app_state plus screenshot, so you can match what the tree says against what is drawn. Ids in the outline are valid for actions, as with get_app_state. A failed capture does not fail the call; the outline comes back with a note saying why. The window is captured without raising it, including on another Space. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps, or \"frontmost\""
                    },
                    "query": {
                        "type": "string",
                        "description": "Only list elements whose role, label or value contains this text, like get_app_state's query"
                    },
                    "max_elements": {
                        "type": "integer",
                        "description": "Maximum elements (or, with query, matches) to list (default 800)"
                    },
                    "screenshot": {
                        "type": "boolean",
                        "description": "Also capture the app's window (default true)",
                        "default": true
                    },
                    "max_width": {
                        "type": "integer",
                        "description": "Downscale the capture to at most this many pixels wide (default 1400, 0 = full resolution)"
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Observe app",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "wait_for_state",
            "description": "Wait until an element whose role, label or value contains `query` appears in (or disappears from) an app's accessibility outline, re-reading it every interval_ms up to timeout_ms. Use it instead of alternating wait and get_app_state while something loads. On success the matching outline is returned and its ids are valid for actions. A timeout is an error whose text includes the last read, and does not mean an earlier action failed. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps, or \"frontmost\""
                    },
                    "query": {
                        "type": "string",
                        "description": "Text to look for in element roles, labels and values (case-insensitive), searched in full like get_app_state's query"
                    },
                    "condition": {
                        "type": "string",
                        "enum": ["appears", "disappears"],
                        "description": "Wait for a match to appear (default) or for every match to be gone",
                        "default": "appears"
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "description": "Give up after this many milliseconds (default 5000, 100 to 30000)"
                    },
                    "interval_ms": {
                        "type": "integer",
                        "description": "Milliseconds between reads (default 250, 50 to 5000)"
                    }
                },
                "required": ["app", "query"]
            },
            "annotations": {
                "title": "Wait for app state",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "edit_text",
            "description": "Replace, append to, or clear a text field's contents and check that the field really holds the result. It writes through the accessibility API where the app honours it and otherwise selects the field's text and types, without taking the user's keyboard; web pages, which often ignore accessibility writes, are typed into. The result says which route worked and whether the value read back matches. A mismatch is an error (verification_failed): re-read the field before trying again. On macOS, line breaks and tabs are written as text, never pressed as Return or Tab; on Windows and Linux a typed append can still send them as those keys. Use press_key to submit or to move focus. Password fields are refused, as with type_text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "element_id": {
                        "type": "string",
                        "description": "Text field or text area from the most recent get_app_state snapshot"
                    },
                    "text": {
                        "type": "string",
                        "description": "Text to write; required unless mode is clear"
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["replace", "append", "clear"],
                        "description": "replace the contents (default), append to them, or clear the field",
                        "default": "replace"
                    },
                    "verify": {
                        "type": "boolean",
                        "description": "Read the field back and fail on a mismatch (default true)",
                        "default": true
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "After acting, wait for the app to finish reacting (up to 2 s) and append a fresh get_app_state of the app you last read, so you can check the result and pick the next target in the same call. Its ids replace every earlier id."
                    },
                    "state_query": {
                        "type": "string",
                        "description": "With return_state, list only elements whose role, label or value contains this text, like get_app_state's query"
                    }
                },
                "required": ["element_id"]
            },
            "annotations": {
                "title": "Edit text field",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "open_resource",
            "description": "Open a URL (http, https, mailto) or a local file or folder, in a chosen app or the default handler, in the background by default so the user's foreground app keeps focus. A browser that is running with no window gets a new one this way. Sites and apps the user's Computer Use policy blocks are refused. Set activate only when the task truly requires the app in front; background-only mode refuses that option. Follow with get_app_state or wait_for_state.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "resource": {
                        "type": "string",
                        "description": "An http(s) or mailto URL, a file:// URL, or an absolute or ~ path to an existing file or folder"
                    },
                    "app": {
                        "type": "string",
                        "description": "Installed app to open it with (name, bundle/desktop id, or path); omit for the default handler"
                    },
                    "activate": {
                        "type": "boolean",
                        "description": "Also bring the app to the foreground (default false). Refused in background-only mode.",
                        "default": false
                    }
                },
                "required": ["resource"]
            },
            "annotations": {
                "title": "Open URL or file",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "list_windows",
            "description": "List an app's windows with their index, title, position and size, and whether each is minimized, the main window or focused within the app. The index is what manage_window takes. Read-only; nothing is raised.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps, or \"frontmost\""
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "List windows",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "manage_window",
            "description": "Minimize, restore, move, resize or close one window of an app, without activating the app, and report the window as it is afterwards. Pick the window by its index from list_windows. close presses the window's close button, which can discard unsaved work or open a save prompt: confirm with the user first. Not every window can be resized or moved; the result says so.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps"
                    },
                    "window": {
                        "type": "integer",
                        "description": "Window index from list_windows (default 0)"
                    },
                    "action": {
                        "type": "string",
                        "enum": ["minimize", "restore", "move", "resize", "close"],
                        "description": "What to do with the window"
                    },
                    "x": {
                        "type": "number",
                        "description": "With move: new left edge in screen points"
                    },
                    "y": {
                        "type": "number",
                        "description": "With move: new top edge in screen points"
                    },
                    "width": {
                        "type": "number",
                        "description": "With resize: new width in points"
                    },
                    "height": {
                        "type": "number",
                        "description": "With resize: new height in points"
                    }
                },
                "required": ["app", "action"]
            },
            "annotations": {
                "title": "Manage window",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "get_media_state",
            "description": "Report what a media player in an app is doing, read from its accessibility controls: playing or paused, muted or not, the current time and duration, and the volume, when the player exposes them (web video in browsers, music and video apps). Fields the player does not expose are reported as unknown. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps"
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Read media state",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "media_control",
            "description": "Play, pause, mute or unmute a media player in an app through its own controls, in the background, then re-read the player to confirm the change. Asking for the state it is already in does nothing and says so. Fails with not_found when the app shows no such control, and with verification_failed when the control was pressed but the state did not change.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps"
                    },
                    "action": {
                        "type": "string",
                        "enum": ["play", "pause", "toggle_play", "mute", "unmute", "toggle_mute"],
                        "description": "What to do with the player"
                    }
                },
                "required": ["app", "action"]
            },
            "annotations": {
                "title": "Control media",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "menu_action",
            "description": "Press an app's menu command by its path, such as \"File > Close Tab\" or \"Format > Font > Bold\", in the background, or list a menu's items with their shortcuts. Prefer it to press_key for any command with consequences: a path names the command exactly, while a shortcut sent to a background app can reach a different item. Without path it lists the app's menus; a path to a menu or submenu lists its items. Titles match ignoring case and a trailing ellipsis. The Apple menu is not available. Commands such as Close, Quit or Delete act at once: confirm with the user first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "App name, bundle id, or pid exactly as reported by list_apps"
                    },
                    "path": {
                        "type": "string",
                        "description": "Menu path separated by \">\", e.g. \"File > Export As PDF\"; a menu or submenu path lists its items, omit to list the menus"
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Menu command",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_open_tab",
            "description": "Open a URL in a new background tab inside the agent's own labelled tab group in the user's signed-in Chrome, and return its tab_id for browser_snapshot, browser_click, browser_type and browser_navigate. The tab opens in the background, so the user's browsing is not interrupted. Use browser_use_tab instead when the user already has the page open and signed in. Requires the Computer Use Chrome extension; a limited fallback mode applies without it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "url": {
                        "type": "string",
                        "description": "Absolute URL to open (default about:blank)"
                    }
                }
            },
            "annotations": {
                "title": "Open browser tab",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_list_tabs",
            "description": "List the tabs in the agent's own Chrome tab group, marking the active one, with the tab_id each other browser tool needs. Pass all=true to see every tab open in the browser, including the user's, so you can pick one to drive with browser_use_tab. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "all": {
                        "type": "boolean",
                        "description": "List every tab in the browser, not just the agent's (default false)"
                    }
                }
            },
            "annotations": {
                "title": "List browser tabs",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_use_tab",
            "description": "Take over a tab the user already has open, instead of opening a new one. Use this when the page is already signed in or mid-flow — a checkout, a draft, a dashboard behind SSO — and re-opening the URL would lose that state. Find the tab_id with browser_list_tabs all=true. The tab stays exactly where it is in the user's window; it is not moved into the agent's group, not activated, and not reloaded. It is never closed by cleanup — call browser_release_tab to hand it back. Ask the user before taking over a tab they are actively working in.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of the user's tab, from browser_list_tabs all=true"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Adopt user's tab",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_release_tab",
            "description": "Hand a tab taken over with browser_use_tab back to the user: the agent stops driving it and the page is left exactly as it is. Call it as soon as you are done with an adopted tab. Use browser_close_tab for tabs the agent opened itself.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of a tab previously adopted with browser_use_tab"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Release adopted tab",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_select_tab",
            "description": "Make one of the agent's tabs the visible one in its window, for example before native keyboard input or a screenshot. browser_snapshot, browser_click, browser_type and browser_press_key work on background tabs, so most tasks never need this. The agent's tabs live in the user's Chrome window, so by default the tab is only shown when the user is already looking at one of the agent's tabs; otherwise it stays in the background, the user keeps their tab, and the reply says it was not brought to front. Pass bring_to_front=true to show it and raise its window regardless; that takes the window from the user, so use it sparingly. The user's own tabs are never selected.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "bring_to_front": {
                        "type": "boolean",
                        "description": "Show the tab and raise its Chrome window even when the user is on one of their own tabs. Default false: the tab is only shown when the user is already on an agent tab."
                    },
                    "index": {
                        "type": "integer",
                        "description": "1-based position within the agent's tabs; fallback mode only, when tab_id is unavailable"
                    }
                }
            },
            "annotations": {
                "title": "Select browser tab",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_close_tab",
            "description": "Close one of the agent's tabs, discarding any unsaved page state. A tab taken over with browser_use_tab is released rather than closed — it belongs to the user. Use browser_close_all_tabs to clean up everything at the end of a task.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "index": {
                        "type": "integer",
                        "description": "1-based position within the agent's tabs; fallback mode only, when tab_id is unavailable"
                    }
                }
            },
            "annotations": {
                "title": "Close browser tab",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_snapshot",
            "description": "List the interactive elements (links, buttons, inputs) on the page in one of the agent's tabs, with the index each one has for browser_click, plus the page title and URL. Inputs show their type, such as input[password]. Works on a background tab, so the user can be looking at something else. Use it before browser_click; use browser_read for the page's text. Read-only. Automatically scopes to the topmost visible dialog when one is open, excluding hidden/inert controls but retaining reachable offscreen controls. Results report scope, total and truncation. Continue with offset and limit on the same tab/session. An element keeps its number until a result reports it gone or the tab navigates to a different page, so earlier numbers stay valid after the page changes within it. After the first snapshot of a page, pass changes_only to see only what changed instead of the whole list.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 2147483647,
                        "description": "Control offset for pagination (default 0). Use the continuation offset from the previous result on an unchanged UI."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 250,
                        "description": "Maximum controls returned per page (default 250, maximum 250)."
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "List only what changed since this caller last saw this page (added, changed and removed elements) instead of every element. The first snapshot of a page, and one where most of it changed, is a full list and says why. Cannot be combined with offset or limit."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Snapshot page elements",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_frames",
            "description": "List embedded frames in one of the agent's tabs. Returns frame_id, accessible title, origin and path with query and fragment removed. supported is true only for an inspectable same-origin document, including same-origin srcdoc. Cross-origin, opaque-origin, closed-shadow, detached and loading frames are listed as unsupported and are not inspected. Does not click, fill, upload or use coordinates. Pass a supported frame_id to browser_form_snapshot. File upload inside a frame is unsupported. Nested frames and all sandboxed frames (including allow-same-origin) are unsupported; no child world is entered for them.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "List browser frames",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_form_snapshot",
            "description": "Read compact form fields in one of the agent's tabs. Returns snapshot_id plus each field's accessible name from its label or aria-labelledby, kept separate from its value, with type, required, checked, invalid, options and validation message. Omits coordinates, unrelated links and every secret value. Indices belong to this form snapshot only, not browser_snapshot. Without frame_id, reads the top-level document and reports embedded frames instead of inspecting them. Pass frame_id from browser_frames to read one inspectable same-origin frame, including same-origin srcdoc; that snapshot cannot fill the top-level document or a sibling. Cross-origin, opaque-origin and closed-shadow frames are unsupported. Custom widgets are marked unsupported. File upload inside a frame is unsupported. Pass snapshot_id to browser_fill. Nested frames and all sandboxed frames (including allow-same-origin) are unsupported; no child world is entered for them.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    },
                    "frame_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 64,
                        "description": "frame_id from browser_frames for one inspectable same-origin frame. Omit to use the top-level document. A snapshot from one document cannot fill another."
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Read browser form",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_read",
            "description": "Read the text of the page in one of the agent's tabs: headings marked with #, then paragraphs, lists and table text in reading order, including content scrolled out of view. Use it to read an article, results or documentation; use browser_snapshot to find something to click. Works on a background tab. Long pages come back in chunks: the result says where it stopped, and offset continues from there. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "query": {
                        "type": "string",
                        "description": "Only return lines containing this text (case-insensitive), each with its neighbouring lines and the heading above it"
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Characters to return (default 20000, at most 200000)"
                    },
                    "offset": {
                        "type": "integer",
                        "description": "Character offset to start from, to continue a page that was cut off (default 0)"
                    },
                    "include_links": {
                        "type": "boolean",
                        "description": "Also list the page's links as text and URL (up to 150)"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Read page text",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_screenshot",
            "description": "See one of the agent's tabs as an image while it stays in the background: the visible part of the page as Chrome renders it for that tab alone. The tab is not selected, its window is not raised, and the screen is not captured. The result text gives the page size in CSS pixels, which is the space browser_click x and y use. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Screenshot a browser tab",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_click",
            "description": "Click in one of the agent's tabs, either an element by its index from browser_snapshot (preferred) or a point given in page coordinates. Pass index or x and y, not both. Works on a background tab. A tab the click opens (a target=_blank link or a popup) becomes one of the agent's tabs; find it with browser_list_tabs. Use click for native app windows. A click can submit forms or follow links, so snapshot first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "index": {
                        "type": "integer",
                        "description": "Element index from the latest browser_snapshot of this tab. Preferred over coordinates."
                    },
                    "expect_label": {
                        "type": "string",
                        "maxLength": 1000,
                        "description": "The label this element has in the browser_snapshot you are acting on. Pass it whenever you reuse a number from an earlier snapshot. If the element now reads differently (the label must match, ignoring case and spacing), nothing is done and the call is refused. It needs an index: a click at x/y refuses it. A text field's label falls back to its value, so filling it changes its label."
                    },
                    "x": {
                        "type": "number",
                        "description": "Page x coordinate in CSS pixels, used together with y when no index is given"
                    },
                    "y": {
                        "type": "number",
                        "description": "Page y coordinate in CSS pixels, used together with x when no index is given"
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "Requires return_state=true. Return only what changed on the page since this caller last saw it (added, changed and removed elements) instead of the full list. The first look at a page, and one where most of it changed, is a full list and says why."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Click in browser",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_select_option",
            "description": "Choose an option of a native select in one of the agent's tabs, by the select's browser_snapshot index and the option's value or visible label. Chrome draws that dropdown outside the page, so browser_snapshot and browser_click cannot reach the option. The selection changes and the page gets input and change events only when the choice changed. A label matches the whole option, ignoring case only when nothing matched exactly. Several values are allowed only on a select with multiple. A missing or disabled option changes nothing and the error lists the options. Works in a background tab. A custom dropdown is still opened with browser_click.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "index": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Index of the select from the latest browser_snapshot of this tab"
                    },
                    "expect_label": {
                        "type": "string",
                        "maxLength": 1000,
                        "description": "The label this element has in the browser_snapshot you are acting on. Pass it whenever you reuse a number from an earlier snapshot. If the element now reads differently (the label must match, ignoring case and spacing), nothing is done and the call is refused. It needs an index: a click at x/y refuses it. A text field's label falls back to its value, so filling it changes its label."
                    },
                    "values": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        },
                        "minItems": 1,
                        "maxItems": 100,
                        "description": "Option values or visible labels to select. One entry for a normal select. Several only when the select allows multiple."
                    }
                },
                "required": ["tab_id", "index", "values"]
            },
            "annotations": {
                "title": "Choose a select option",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_hover",
            "description": "Rest the agent's pointer on an element in one of the agent's tabs, by its browser_snapshot index, so a menu or tooltip that appears on hover can open. Nothing is pressed. In a tab Chrome is showing, this is a real mouse move and CSS :hover applies. In a background tab the move is delivered as page events, so hover listeners run and CSS :hover does not. If another element covers the target, the call fails and names that.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "index": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Element index from the latest browser_snapshot of this tab"
                    },
                    "expect_label": {
                        "type": "string",
                        "maxLength": 1000,
                        "description": "The label this element has in the browser_snapshot you are acting on. Pass it whenever you reuse a number from an earlier snapshot. If the element now reads differently (the label must match, ignoring case and spacing), nothing is done and the call is refused. It needs an index: a click at x/y refuses it. A text field's label falls back to its value, so filling it changes its label."
                    }
                },
                "required": ["tab_id", "index"]
            },
            "annotations": {
                "title": "Hover a page element",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_handle_dialog",
            "description": "Answer the JavaScript dialog (alert, confirm, prompt, or leave-page) open in one of the agent's tabs. While one is open the page is paused: browser_snapshot shows the dialog instead of the page, and other browser commands on the tab say a dialog is open. accept presses OK and dismiss presses Cancel. prompt_text is entered into a prompt before accepting it; without it, a prompt is accepted with its default text. Pass dialog_id from the snapshot so a dialog that replaced the one you read is refused. A dialog that opened before the agent attached cannot be seen or answered. Accepting a confirm can submit, delete, or leave a page, so read the message first. Zen is unsupported.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "action": {
                        "type": "string",
                        "enum": ["accept", "dismiss"],
                        "description": "accept presses OK. dismiss presses Cancel."
                    },
                    "dialog_id": {
                        "type": "string",
                        "description": "dialog id from browser_snapshot, such as d1. Required to avoid answering a dialog that replaced the one you read."
                    },
                    "prompt_text": {
                        "type": "string",
                        "description": "Text to enter when accepting a prompt. Omit to accept the dialog's default text."
                    }
                },
                "required": ["tab_id", "action", "dialog_id"]
            },
            "annotations": {
                "title": "Answer a JavaScript dialog",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_page_errors",
            "description": "List problems the page in one of the agent's tabs has reported: uncaught exceptions and console errors Chrome still holds, and failed requests since the agent attached (network errors and HTTP status 400 and above), oldest first, at most 50. URLs have query, fragment, and credentials removed. Headers, cookies, and bodies are never read. Read-only. Zen is unsupported.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Read page errors",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_type",
            "description": "Type text into the field that currently has focus in one of the agent's tabs; browser_click the field first. Text is inserted at the caret without clearing existing content. Use browser_press_key for Enter, Tab, Escape or Backspace, and type_text for native apps.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "text": {
                        "type": "string",
                        "description": "Exact text to type into the focused field"
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "Requires return_state=true. Return only what changed on the page since this caller last saw it (added, changed and removed elements) instead of the full list. The first look at a page, and one where most of it changed, is a full list and says why."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    }
                },
                "required": ["tab_id", "text"]
            },
            "annotations": {
                "title": "Type in browser",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_fill",
            "description": "Replace independent ordinary fields in one of the agent's tabs. Requires snapshot_id and field indices from browser_form_snapshot for that same tab and document. Pass the same frame_id when that snapshot was taken in a frame. A top-level snapshot cannot fill a frame, and one frame's snapshot cannot fill a sibling. The whole plan is validated before anything changes: ownership, the committed parent page, child origin policy, frame and document identity, snapshot identity, duplicate indices, radio and select options, and password, code, file or submit controls. Navigating or replacing the frame after the snapshot is refused before mutation. Supported fields are replaced with the native value or checked setter and input/change events, then read back. Does not press Enter or submit. Stops when the structure changes, a new dependent control appears, a value is not retained, or the outcome is unknown. Earlier fields stay as set and are not rolled back; take a new browser_form_snapshot before filling anything else. Custom widgets and file upload inside a frame are unsupported. Nested frames and all sandboxed frames (including allow-same-origin) are unsupported; no child world is entered for them.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "snapshot_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 200,
                        "description": "snapshot_id from browser_form_snapshot for this tab and document"
                    },
                    "entries": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 40,
                        "description": "Fields to replace, in order. Each index comes from the same browser_form_snapshot.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "index": {
                                    "type": "integer",
                                    "description": "Field index from browser_form_snapshot"
                                },
                                "value": {
                                    "description": "String for text, textarea, radio option and single select. Boolean for checkbox. Array of strings for a multiple select."
                                }
                            },
                            "required": ["index", "value"]
                        }
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "Requires return_state=true. Return only what changed on the page since this caller last saw it (added, changed and removed elements) instead of the full list. The first look at a page, and one where most of it changed, is a full list and says why."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    },
                    "frame_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 64,
                        "description": "frame_id from browser_frames for one inspectable same-origin frame. Omit to use the top-level document. A snapshot from one document cannot fill another."
                    }
                },
                "required": ["tab_id", "snapshot_id", "entries"]
            },
            "annotations": {
                "title": "Fill browser form",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_upload_file",
            "description": "Attach local files to a file input in one of the agent's tabs using the browser debugging protocol, without opening the system file picker or fabricating File objects. Pick the input by its index from browser_snapshot (inputs show as input[file], including styled hidden ones). Pass absolute readable file paths on this machine; the MCP server validates them before the extension attaches them. This confirms the input received the file(s) (selected), not that the website finished uploading or accepted them. Does not submit the form — click the page's upload or submit control yourself after verifying with browser_snapshot. Prefer this over clicking a file input when you already know the exact path. Requires a fresh snapshot of the same committed document. Captures selection event metadata, including when the page clears the input. attachment_unverified means attachment was attempted: inspect before retrying. Post-state errors do not undo a selected result.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "index": {
                        "type": "integer",
                        "description": "File-input index from the latest browser_snapshot of this tab"
                    },
                    "paths": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 20,
                        "items": {
                            "type": "string",
                            "description": "Absolute path to a readable regular file on this computer"
                        },
                        "description": "Local file(s) to attach. Use one path for single-file inputs; use several only when the snapshot shows a multiple file input."
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "Requires return_state=true. Return only what changed on the page since this caller last saw it (added, changed and removed elements) instead of the full list. The first look at a page, and one where most of it changed, is a full list and says why."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition was checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    }
                },
                "required": ["tab_id", "index", "paths"]
            },
            "annotations": {
                "title": "Upload file in browser",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_request_credentials",
            "description": "Ask the user to sign in on the page in one of the agent's tabs without the values passing through you. Chrome shows the user a small window naming the site's real origin, with one field per input you list; what they type goes straight into those inputs and is never returned to you. Use it for passwords, verification codes and any secret instead of browser_type, and never ask the user to paste a secret into the conversation. Take the input indices from browser_snapshot (password inputs show as input[password]), then click the page's sign-in button yourself. Waits until the user answers, cancels, or the time runs out.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "fields": {
                        "type": "array",
                        "description": "The inputs to fill, in the order the user should see them (1 to 6)",
                        "items": {
                            "type": "object",
                            "properties": {
                                "index": {
                                    "type": "integer",
                                    "description": "Input index from the latest browser_snapshot of this tab"
                                },
                                "kind": {
                                    "type": "string",
                                    "enum": ["username", "email", "password", "code", "text"],
                                    "description": "What the user is asked for; inferred from the input's type when omitted"
                                }
                            },
                            "required": ["index"]
                        }
                    },
                    "reason": {
                        "type": "string",
                        "description": "One sentence the user sees explaining why you need to sign in"
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "description": "How long to wait for the user (default 180, at most 600)"
                    }
                },
                "required": ["tab_id", "fields"]
            },
            "annotations": {
                "title": "Ask the user to sign in",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "browser_press_key",
            "description": "Press Enter, Tab, Escape or Backspace in one of the agent's tabs, for example Enter to submit a form after browser_type. Only these four keys are supported; use browser_type for characters. Tab moves focus to the next field and says which element has it; it fails rather than leave focus where it was. Enter can submit forms and Backspace deletes, so check the page state with browser_snapshot first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "key": {
                        "type": "string",
                        "enum": ["Enter", "Tab", "Escape", "Backspace"],
                        "description": "Key to press"
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "Requires return_state=true. Return only what changed on the page since this caller last saw it (added, changed and removed elements) instead of the full list. The first look at a page, and one where most of it changed, is a full list and says why."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    }
                },
                "required": ["tab_id", "key"]
            },
            "annotations": {
                "title": "Press key in browser",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_close_all_tabs",
            "description": "Close every tab the agent opened, including tabs its clicks opened, and remove its tab group. Tabs taken over with browser_use_tab are released back to the user, not closed. Call this when finished with the browser so no empty group is left in the user's tab strip. The MCP process also runs this automatically when the Computer Use session ends. Unsaved state in the agent's tabs is lost.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    }
                }
            },
            "annotations": {
                "title": "Close all agent tabs",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "browser_navigate",
            "description": "Point one of the agent's tabs at a different URL, replacing the current page; unsaved page state is lost. Use browser_open_tab to keep the current page and open another. Follow with browser_snapshot, since element indices reset after navigation.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 128,
                        "description": "Stable task or thread ID. Pass the same value on every browser call for this task. Different IDs isolate tabs and cleanup within one MCP process. Omit for the default process session."
                    },
                    "tab_id": {
                        "type": "integer",
                        "description": "tab_id of one of the agent's tabs, from browser_open_tab or browser_list_tabs"
                    },
                    "url": {
                        "type": "string",
                        "description": "Absolute URL to load in the tab"
                    },
                    "changes_only": {
                        "type": "boolean",
                        "description": "Requires return_state=true. Return only what changed on the page since this caller last saw it (added, changed and removed elements) instead of the full list. The first look at a page, and one where most of it changed, is a full list and says why."
                    },
                    "return_state": {
                        "type": "boolean",
                        "description": "Append a current snapshot and readiness status after acting. Without wait_for_selector, only a short pause and bounded navigation wait are used; SPA readiness is not guaranteed. An element keeps its number until the result reports it gone; after navigating to a different page, take a new browser_snapshot. A timeout does not mean the action failed: re-observe with browser_snapshot before repeating it."
                    },
                    "wait_for_selector": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 2000,
                        "description": "Wait for any visible element matching this CSS selector in the page, including open shadow roots (web components); child frames are not searched, and a timeout says how many were visible. On actions requires return_state=true. Returns readiness met, timeout or error; only this condition is checked, not general app readiness. Prefer a selector specific to the expected new UI."
                    },
                    "wait_timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 10000,
                        "description": "Bound for wait_for_selector in milliseconds (default 8000, maximum 10000; 0 checks once). Requires wait_for_selector. Timeout preserves action success and returns current state. Use browser_snapshot with the same wait to re-observe without repeating an action."
                    }
                },
                "required": ["tab_id", "url"]
            },
            "annotations": {
                "title": "Navigate browser tab",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "file_picker_state",
            "description": "Inspect native macOS Open panels linked to the requested app. Prefer browser_upload_file for web attachments. Returns short-lived picker IDs and discovery limits; inaccessible hosted panels are not guessed. Unsupported on Windows/Linux.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string"
                    },
                    "window": {
                        "type": "integer",
                        "minimum": 0
                    }
                },
                "required": ["app"]
            },
            "annotations": {
                "title": "Inspect native file picker",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            },
            "title": "Inspect native file picker"
        },
        {
            "name": "file_picker_choose",
            "description": "Choose an exact readable local file or cancel an observed native macOS Open panel. Requires picker_id from file_picker_state (expires after 120 seconds). path is required for choose; omit for cancel. Verifies exact selected URL and panel closure only: independently verify the website attachment/upload. English controls supported. Keyboard recovery requires an already-focused picker and is refused in strict background mode. Unsupported on Windows/Linux.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string"
                    },
                    "picker_id": {
                        "type": "string"
                    },
                    "action": {
                        "type": "string",
                        "enum": ["choose", "cancel"],
                        "default": "choose"
                    },
                    "path": {
                        "type": "string"
                    },
                    "timeout_seconds": {
                        "type": "number",
                        "minimum": 1,
                        "maximum": 15,
                        "default": 5
                    }
                },
                "required": ["app", "picker_id"]
            },
            "annotations": {
                "title": "Choose native picker file",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            },
            "title": "Choose native picker file"
        },
        {
            "name": "browser_preserve_tab",
            "title": "Preserve application tab",
            "description": "Release an owned tab to the user without closing, navigating or activating it. A verified durable marker protects it from stale disconnect cleanup. Redacts checkpoint URL query, fragment and userinfo. This preserves the open tab, not a server-side draft or browser-crash recovery. Old session loses ownership; explicitly re-adopt with browser_use_tab to resume. Inspect preservation_unverified/tab_gone before recreating anything.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": {
                        "type": "integer",
                        "minimum": 0
                    },
                    "session_id": {
                        "type": "string"
                    }
                },
                "required": ["tab_id"]
            },
            "annotations": {
                "title": "Preserve application tab",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::{MACOS_ONLY_TOOLS, all_tool_defs, tool_defs};

    /// The macOS server advertises exactly these tools. Drifting apart would
    /// silently give a model different capabilities per platform.
    #[test]
    fn advertises_the_macos_tool_surface() {
        let defs = all_tool_defs();
        let names: Vec<&str> = defs
            .as_array()
            .expect("tool defs are an array")
            .iter()
            .map(|tool| tool["name"].as_str().expect("tool has a name"))
            .collect();

        assert_eq!(names.len(), 56, "tool count drifted from the macOS server");
        for expected in [
            "list_apps",
            "open_app",
            "get_app_state",
            "click",
            "type_text",
            "press_key",
            "scroll",
            "activate_app",
            "screenshot",
            "list_displays",
            "right_click",
            "drag",
            "set_value",
            "zoom",
            "hover",
            "wait",
            "run_steps",
            "select_text",
            "read_text",
            "clipboard_read",
            "clipboard_write",
            "observe_app",
            "wait_for_state",
            "edit_text",
            "open_resource",
            "list_windows",
            "manage_window",
            "get_media_state",
            "media_control",
            "menu_action",
            "browser_open_tab",
            "browser_list_tabs",
            "browser_use_tab",
            "browser_release_tab",
            "browser_select_tab",
            "browser_close_tab",
            "browser_snapshot",
            "browser_frames",
            "browser_read",
            "browser_screenshot",
            "browser_click",
            "browser_select_option",
            "browser_hover",
            "browser_handle_dialog",
            "browser_page_errors",
            "browser_type",
            "browser_form_snapshot",
            "browser_fill",
            "browser_upload_file",
            "browser_request_credentials",
            "browser_press_key",
            "browser_close_all_tabs",
            "browser_navigate",
        ] {
            assert!(names.contains(&expected), "missing tool {expected}");
        }
    }

    #[test]
    fn macos_only_tools_are_not_advertised() {
        let advertised = tool_defs();
        let names: Vec<&str> = advertised
            .as_array()
            .expect("tool defs are an array")
            .iter()
            .map(|tool| tool["name"].as_str().expect("tool has a name"))
            .collect();
        let all = all_tool_defs();
        let all_names: Vec<&str> = all
            .as_array()
            .expect("tool defs are an array")
            .iter()
            .map(|tool| tool["name"].as_str().expect("tool has a name"))
            .collect();
        for tool in MACOS_ONLY_TOOLS {
            assert!(all_names.contains(&tool), "{tool} left the shared schema");
            assert!(!names.contains(&tool), "{tool} is advertised");
        }
        assert!(names.contains(&"list_windows"));
    }

    #[test]
    fn every_tool_has_a_top_level_title_matching_its_annotation() {
        for tool in tool_defs().as_array().expect("tool defs are an array") {
            assert!(tool["title"].is_string(), "{} has no title", tool["name"]);
            assert_eq!(tool["title"], tool["annotations"]["title"]);
        }
    }

    #[test]
    fn every_tool_declares_an_object_input_schema() {
        for tool in tool_defs().as_array().expect("tool defs are an array") {
            let schema = &tool["inputSchema"];
            assert_eq!(
                schema["type"].as_str(),
                Some("object"),
                "{} has a non-object input schema",
                tool["name"]
            );
            assert!(
                schema["properties"].is_object(),
                "{} is missing properties",
                tool["name"]
            );
        }
    }
}
