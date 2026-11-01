// PDF 阅读器 · Tauri 原生后端
// 提供渲染器所需的 pdf_meta（只 stat，不读字节）与 read_pdf（原始字节直传）
// 以及文件关联打开事件。

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Emitter, Manager};

#[derive(Serialize)]
struct PdfMeta {
    name: String,
    size: u64,
    last_modified: u64,
}

/// 校验路径并返回 (路径, 元数据)。
///
/// 校验集中在一处，是因为两个命令都要用同一套规则：绝对路径、.pdf 后缀、
/// 必须是普通文件。分开写两份，迟早会出现「meta 通过、读取拒绝」的错位。
fn resolve_pdf(file_path: &str) -> Result<(PathBuf, std::fs::Metadata), String> {
    let p = PathBuf::from(file_path);
    if !p.is_absolute() {
        return Err("参数必须是绝对路径".to_string());
    }
    let is_pdf = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return Err("仅支持 .pdf 文件".to_string());
    }
    let meta = std::fs::metadata(&p).map_err(|e| format!("文件不可读: {e}"))?;
    if !meta.is_file() {
        return Err("不是文件".to_string());
    }
    Ok((p, meta))
}

fn pdf_name(p: &Path) -> String {
    p.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document.pdf".to_string())
}

fn last_modified_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 只返回元数据（一次 stat）。前端先拿它渲染标题与标签，再单独取字节，
/// 这样打开大文件时标题能立刻出现，而不是等整份文件传完。
#[tauri::command]
fn pdf_meta(file_path: String) -> Result<PdfMeta, String> {
    let (p, meta) = resolve_pdf(&file_path)?;
    Ok(PdfMeta {
        name: pdf_name(&p),
        size: meta.len(),
        last_modified: last_modified_ms(&meta),
    })
}

/// 返回 PDF 的原始字节。
///
/// 这里刻意返回 `tauri::ipc::Response` 而不是 `Vec<u8>` 或 base64 字符串：
/// 序列化成 JSON 数组会把每个字节变成 1–4 个字符，base64 要多占 33%，
/// 而且两者都要在 Rust 侧再复制一份字符串再让前端解析。原始字节直传只复制
/// 一次，30 MB 的论文少掉约 70 MB 峰值内存和一次全量 base64 编解码。
#[tauri::command]
fn read_pdf(file_path: String) -> Result<tauri::ipc::Response, String> {
    let (p, _meta) = resolve_pdf(&file_path)?;
    let data = std::fs::read(&p).map_err(|e| format!("文件不可读: {e}"))?;
    Ok(tauri::ipc::Response::new(data))
}

/// 打开 Windows「麦克风隐私」设置页。
///
/// 语音笔记被拒绝时，前端只能给提示，没法替用户改系统开关；直接把用户送到
/// 对应的设置页，比让他自己在设置里翻三层要可靠得多。
#[tauri::command]
fn open_mic_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法打开系统设置: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("当前平台不支持该操作".to_string())
    }
}

/// 把启动参数里的 .pdf 路径广播给前端（文件关联 / 二次实例打开）
fn emit_open_file(app: &tauri::AppHandle, path: String) {
    if let Err(e) = app.emit("open-file", path) {
        eprintln!("emit open-file failed: {e}");
    }
}

/// 把已有窗口叫到最前（第二次启动时不再新开窗口）
fn focus_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// 给本应用自己的来源写入「麦克风 = 允许」。
///
/// 为什么不能只靠 `on_permission_request`：WebView2 的授权弹窗被关掉几次之后，
/// Chromium 会启用 permission_autoblocking —— 之后它直接静音该权限、根本不再询问，
/// 宿主也就收不到 PermissionRequested 事件，`getUserMedia` 直接抛 NotAllowedError。
/// 用户看到的就是「没允许麦克风」，而且怎么点都没反应。
/// `SetPermissionState` 写的是显式的「已允许」，优先级高于自动拦截，能把这个死结解开。
#[cfg(windows)]
fn grant_mic_permission(win: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Profile4, ICoreWebView2SetPermissionStateCompletedHandler, ICoreWebView2_13,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use windows::core::{Interface, PCWSTR};

    let _ = win.with_webview(|webview| {
        let controller = webview.controller();
        unsafe {
            let Ok(core) = controller.CoreWebView2() else {
                return;
            };
            // Profile 在 ICoreWebView2_13 上，基接口里没有
            let Ok(core13) = core.cast::<ICoreWebView2_13>() else {
                return;
            };
            let Ok(profile) = core13.Profile() else {
                return;
            };
            // SetPermissionState 在 ICoreWebView2Profile4 上
            let Ok(profile4) = profile.cast::<ICoreWebView2Profile4>() else {
                return;
            };
            // Tauri 自定义协议在 Windows 上的页面来源；两种写法都写一遍，命中哪个都行
            for origin in ["http://tauri.localhost", "http://tauri.localhost:80"] {
                let wide: Vec<u16> = origin.encode_utf16().chain(std::iter::once(0)).collect();
                let _ = profile4.SetPermissionState(
                    COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                    PCWSTR(wide.as_ptr()),
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                    None::<&ICoreWebView2SetPermissionStateCompletedHandler>,
                );
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例：重复启动只唤醒已有窗口，并把参数里的 PDF 交给前端开成新标签
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            focus_main(app);
            if let Some(f) = argv.iter().find(|a| a.to_lowercase().ends_with(".pdf")) {
                emit_open_file(app, f.clone());
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // 麦克风权限：WebView2 默认会弹一个自己的授权框，被关掉几次后 Chromium 的
        // 自动拦截（permission_autoblocking）会永久静音该权限，之后 getUserMedia 直接
        // 抛 NotAllowedError —— 用户看到的就是“没允许麦克风”。这里显式放行本应用
        // 自己的语音笔记采集，其余权限仍走 WebView2 默认行为。
        .on_permission_request(|_webview, kind| match kind {
            PermissionKind::Microphone => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .invoke_handler(tauri::generate_handler![
            pdf_meta,
            read_pdf,
            open_mic_settings
        ])
        .setup(|app| {
            // 麦克风权限：页面来源固定，直接写死允许，绕开被自动拦截的授权弹窗
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                grant_mic_permission(&win);
            }

            let args: Vec<String> = std::env::args().skip(1).collect();
            if let Some(f) = args.iter().find(|a| a.to_lowercase().ends_with(".pdf")) {
                let app = app.handle().clone();
                let f = f.clone();
                // 等窗口就绪后再发，确保前端已注册监听
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(800));
                    emit_open_file(&app, f);
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                // 不需要额外处理；关闭最后一个窗口由配置决定
                let _ = window;
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
