use zed_extension_api::{self as zed, LanguageServerId, Result};

/// The server source is embedded at build time and written to Zed's working
/// directory at startup, because that directory does not contain the repo files.
const SERVER_JS: &str = include_str!("../server/server.js");

/// LSP server launched with Node.js.
struct LatexPreviewExtension;

impl zed::Extension for LatexPreviewExtension {
    fn new() -> Self {
        LatexPreviewExtension
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        let node = worktree.which("node").ok_or_else(|| {
            "Could not find `node` in PATH. Install it with: brew install node".to_string()
        })?;

        let work_dir = std::env::current_dir().map_err(|e| e.to_string())?;
        let server_dir = work_dir.join("server");
        std::fs::create_dir_all(&server_dir)
            .map_err(|e| format!("Could not create {}: {e}", server_dir.display()))?;

        let server = server_dir.join("server.js");
        std::fs::write(&server, SERVER_JS)
            .map_err(|e| format!("Could not write {}: {e}", server.display()))?;

        Ok(zed::Command {
            command: node,
            args: vec![server.to_string_lossy().to_string()],
            env: Default::default(),
        })
    }
}

zed::register_extension!(LatexPreviewExtension);
