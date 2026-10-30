// PDF 阅读器 · Tauri 原生后端
// 提供渲染器所需的 read_pdf（读取本地 PDF 返回字节）与文件关联打开事件。

use serde::Serialize;
use std::path::PathBuf;
use tauri::{Emitter, Manager};

#[derive(Serialize)]
struct PdfFile {
    name: String,
    size: u64,
    last_modified: u64,
    data_base64: String, // PDF 字节的 base64，前端解码为 Uint8Array
}

#[tauri::command]
fn read_pdf(file_path: String) -> Result<PdfFile, String> {
    let p = PathBuf::from(&file_path);
    if !p.is_absolute() {
        return Err("参数必须是绝对路径".to_string());
    }
    if p.extension().and_then(|e| e.to_str()) != Some("pdf") {
        return Err("仅支持 .pdf 文件".to_string());
    }
    let meta = std::fs::metadata(&p).map_err(|e| format!("文件不可读: {e}"))?;
    if !meta.is_file() {
        return Err("不是文件".to_string());
    }
    let data = std::fs::read(&p).map_err(|e| e.to_string())?;
    let last_modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let name = p
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document.pdf".to_string());
    Ok(PdfFile {
        name,
        size: meta.len(),
        last_modified,
        data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &data),
    })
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
        .invoke_handler(tauri::generate_handler![read_pdf])
        .setup(|app| {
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