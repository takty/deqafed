use std::{fs, path::{Path, PathBuf}};

#[derive(serde::Serialize)]
struct OpenedFile {
    path: String,
    text: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderEntry {
    name: String,
    path: String,
    is_directory: bool,
}

#[tauri::command]
fn startup_paths() -> Vec<String> {
    std::env::args_os().skip(1)
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

#[tauri::command]
fn list_monospace_fonts() -> Vec<String> {
    let mut database = fontdb::Database::new();
    database.load_system_fonts();

    let mut families: Vec<String> = database
        .faces()
        .filter(|face| face.monospaced)
        .flat_map(|face| face.families.iter().map(|(family, _)| family.clone()))
        .collect();
    families.sort_by_cached_key(|family| family.to_lowercase());
    families.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    families
}

#[derive(serde::Serialize)]
#[serde(tag = "key", content = "detail", rename_all = "camelCase")]
enum CommandError {
    ReadFile(String),
    ReadFolder(String),
    ReadDroppedPath(String),
    SaveFile(String),
    FileAlreadyOpen,
    #[cfg(target_os = "windows")]
    FileDirectory,
    #[cfg(target_os = "windows")]
    OpenTerminal(String),
    #[cfg(not(target_os = "windows"))]
    TerminalUnavailable,
}

#[tauri::command]
fn pick_folder() -> Option<String> {
    rfd::FileDialog::new()
        .pick_folder()
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn list_folder(path: PathBuf) -> Result<Vec<FolderEntry>, CommandError> {
    read_folder(&path).map_err(|error| {
        CommandError::ReadFolder(format!("{}: {error}", path.display()))
    })
}

fn read_folder(path: &Path) -> std::io::Result<Vec<FolderEntry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let is_directory = file_type.is_dir();
        let path = entry.path();
        if !is_directory && !(file_type.is_file()
            && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("java")))
        {
            continue;
        }
        entries.push(FolderEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            is_directory,
        });
    }
    entries.sort_by(|a, b| {
        b.is_directory.cmp(&a.is_directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}

#[tauri::command]
fn open_file(java_files: String, all_files: String) -> Result<Option<OpenedFile>, CommandError> {
    let Some(path) = rfd::FileDialog::new()
        .add_filter(java_files, &["java"])
        .add_filter(all_files, &["*"])
        .pick_file()
    else {
        return Ok(None);
    };
    read_opened_file(&path).map(Some)
}

#[tauri::command]
async fn read_dropped_file(path: PathBuf) -> Result<OpenedFile, CommandError> {
    read_opened_file(&path)
}

#[tauri::command]
async fn dropped_path_is_directory(path: PathBuf) -> Result<bool, CommandError> {
    is_directory(&path).map_err(|error| CommandError::ReadDroppedPath(error.to_string()))
}

fn is_directory(path: &Path) -> std::io::Result<bool> {
    fs::metadata(path).map(|metadata| metadata.is_dir())
}

fn read_opened_file(path: &Path) -> Result<OpenedFile, CommandError> {
    let text = fs::read_to_string(path).map_err(|error| CommandError::ReadFile(error.to_string()))?;
    Ok(OpenedFile { path: path.to_string_lossy().into_owned(), text })
}

#[tauri::command]
fn save_file(
    path: Option<String>,
    name: String,
    text: String,
    other_paths: Vec<String>,
    java_files: String,
) -> Result<Option<String>, CommandError> {
    let target = match path {
        Some(path) => PathBuf::from(path),
        None => match rfd::FileDialog::new().add_filter(java_files, &["java"]).set_file_name(&name).save_file() {
            Some(path) => path,
            None => return Ok(None),
        },
    };
    let target_key = target.to_string_lossy().replace('/', "\\").to_lowercase();
    if other_paths.iter().any(|p| p.replace('/', "\\").to_lowercase() == target_key) {
        return Err(CommandError::FileAlreadyOpen);
    }
    fs::write(&target, text).map_err(|error| CommandError::SaveFile(error.to_string()))?;
    Ok(Some(target.to_string_lossy().into_owned()))
}

#[tauri::command]
fn confirm_save(title: String, description: String, save: String, discard: String, cancel: String) -> &'static str {
    use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
    match MessageDialog::new()
        .set_level(MessageLevel::Warning)
        .set_title(title)
        .set_description(description)
        .set_buttons(MessageButtons::YesNoCancelCustom(save.clone(), discard.clone(), cancel))
        .show()
    {
        MessageDialogResult::Yes => "save",
        MessageDialogResult::No => "discard",
        MessageDialogResult::Custom(label) if label == save => "save",
        MessageDialogResult::Custom(label) if label == discard => "discard",
        _ => "cancel",
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn open_terminal(path: String) -> Result<(), CommandError> {
    let directory = Path::new(&path).parent().ok_or(CommandError::FileDirectory)?;
    std::process::Command::new("cmd.exe")
        .arg("/K")
        .current_dir(directory)
        .spawn()
        .map_err(|error| CommandError::OpenTerminal(error.to_string()))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn open_terminal(path: String) -> Result<(), CommandError> {
    let _ = path;
    Err(CommandError::TerminalUnavailable)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            startup_paths,
            list_monospace_fonts,
            pick_folder,
            list_folder,
            open_file,
            read_dropped_file,
            dropped_path_is_directory,
            save_file,
            confirm_save,
            open_terminal
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{is_directory, read_folder};
    use std::{fs, path::PathBuf, time::{SystemTime, UNIX_EPOCH}};

    struct TestFolder(PathBuf);

    impl TestFolder {
        fn new() -> Self {
            let unique = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("deqafed-folder-test-{}-{unique}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestFolder {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn folder_listing_filters_sorts_and_supports_nested_folders() {
        let folder = TestFolder::new();
        fs::create_dir(folder.0.join("src")).unwrap();
        fs::write(folder.0.join("Zoo.java"), "").unwrap();
        fs::write(folder.0.join("alpha.JAVA"), "").unwrap();
        fs::write(folder.0.join("notes.txt"), "").unwrap();
        fs::write(folder.0.join("src").join("Nested.java"), "").unwrap();

        let entries = read_folder(&folder.0).unwrap();
        let names: Vec<_> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["src", "alpha.JAVA", "Zoo.java"]);
        assert!(entries[0].is_directory);
        assert!(!entries[1].is_directory);
        let nested = read_folder(&folder.0.join("src")).unwrap();
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0].name, "Nested.java");
    }

    #[test]
    fn missing_folder_returns_an_error() {
        let folder = TestFolder::new();
        assert!(read_folder(&folder.0.join("missing")).is_err());
    }

    #[test]
    fn dropped_path_distinguishes_directories_files_and_missing_paths() {
        let folder = TestFolder::new();
        let file = folder.0.join("Example.java");
        fs::write(&file, "").unwrap();

        assert!(is_directory(&folder.0).unwrap());
        assert!(!is_directory(&file).unwrap());
        assert!(is_directory(&folder.0.join("missing")).is_err());
    }
}
