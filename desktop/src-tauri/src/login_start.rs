//! Start at login. On the Mac this is the autostart plugin's login item, unchanged. On Windows the plugin's Run key is
//! only run late, after Explorer and its startup delay (minutes on a busy work laptop), so BrainAI starts from a
//! per-user scheduled task instead, which Windows runs at logon. The Run key stays as the fallback for computers
//! where Task Scheduler is blocked for users.
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Wry};
use tauri_plugin_autostart::ManagerExt;

static CHANGING: Mutex<()> = Mutex::new(());

/// Held by whoever changes or reads the login item (the startup thread, a tray click), so two of them never
/// interleave: one could undo the other's enable, and both would write the same temporary file.
pub fn lock() -> MutexGuard<'static, ()> {
    CHANGING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Which start entry is used once the task has been tried.
#[cfg(any(windows, test))]
#[derive(Debug, PartialEq)]
enum Entry {
    /// The task exists: the Run key entry is removed, or BrainAI would start twice.
    Task,
    /// No task could be made: the plugin's Run key keeps "Open at login" working.
    RunKey,
}

#[cfg(any(windows, test))]
fn entry_after(task_created: bool) -> Entry {
    if task_created { Entry::Task } else { Entry::RunKey }
}

/// Start at login is on when either entry exists. The second check runs only when the first says no.
#[cfg(any(windows, test))]
fn enabled_from(task: impl FnOnce() -> bool, run_key: impl FnOnce() -> bool) -> bool {
    task() || run_key()
}

/// The accounts the task can be made for, best first: the SID (also fine on Entra ID laptops, where DOMAIN\name is
/// rejected), then DOMAIN\name, then the plain name when there is no domain. Each is labelled for the log.
#[cfg(any(windows, test))]
fn identities(sid: Option<String>, domain: Option<String>, name: &str) -> Vec<(&'static str, String)> {
    let mut out = Vec::new();
    if let Some(sid) = sid {
        out.push(("SID", sid));
    }
    match domain.filter(|d| !d.is_empty()) {
        Some(d) => out.push(("domain and name", format!(r"{d}\{name}"))),
        None => out.push(("name", name.to_string())),
    }
    out
}

/// The line the server log gets once per start, so a blocked Task Scheduler does not go unnoticed. Ok says which
/// account worked; Err is the last thing Task Scheduler said.
#[cfg(any(windows, test))]
fn log_text(made: Result<&str, &str>) -> String {
    match made {
        Ok(who) => format!("Start at login: scheduled task (by {who})."),
        Err(why) => format!("Start at login: Run key (Task Scheduler said: {}).", why.lines().next().unwrap_or("").trim()),
    }
}

/// Task Scheduler's name for the task: a BrainAI folder, and one task per Windows user, because task names are shared
/// by the whole computer.
#[cfg(any(windows, test))]
fn task_name(user: &str) -> String {
    format!(r"\BrainAI\Start at login ({user})")
}

/// Turns start at login on. Ok means it is on, by the task or by the Run key.
pub fn enable(app: &AppHandle<Wry>) -> Result<(), String> {
    #[cfg(windows)]
    {
        let made = windows::create_task();
        crate::log_line(app, &log_text(made.as_ref().map(|w| *w).map_err(String::as_str)));
        if entry_after(made.is_ok()) == Entry::Task {
            let _ = app.autolaunch().disable();
            return Ok(());
        }
    }
    app.autolaunch().enable().map_err(|e| e.to_string())
}

pub fn disable(app: &AppHandle<Wry>) {
    #[cfg(windows)]
    windows::delete_task();
    let _ = app.autolaunch().disable();
}

pub fn is_enabled(app: &AppHandle<Wry>) -> bool {
    #[cfg(windows)]
    return enabled_from(windows::task_exists, || app.autolaunch().is_enabled().unwrap_or(false));
    #[cfg(not(windows))]
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Text that is safe inside an XML element: the five characters XML reserves are replaced.
#[cfg(any(windows, test))]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// The task definition schtasks reads. Logon of this user only, no delay, no elevation, normal priority (the task
/// default of 7 would run BrainAI and its server below normal), and no time limit (the app is meant to keep running). It
/// starts in the app's own folder (a task-started process would otherwise start in System32).
#[cfg(any(windows, test))]
fn task_xml(user: &str, exe: &str, arg: &str, folder: &str) -> String {
    let (user, exe, arg, folder) = (xml_escape(user), xml_escape(exe), xml_escape(arg), xml_escape(folder));
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{exe}</Command>
      <Arguments>{arg}</Arguments>
      <WorkingDirectory>{folder}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"#
    )
}

/// UTF-16 little endian with a byte order mark, which is what schtasks expects of an XML file.
#[cfg(any(windows, test))]
fn utf16_le_with_bom(text: &str) -> Vec<u8> {
    let mut out = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

#[cfg(windows)]
mod windows {
    use super::{identities, task_name, task_xml, utf16_le_with_bom};
    use std::ffi::OsStr;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// How long Task Scheduler gets to answer before it counts as failed (it can hang behind group policy).
    const WAIT: Duration = Duration::from_secs(10);

    /// Runs a program with no window and waits for it up to WAIT. An error carries stderr's text.
    fn run(program: &std::path::Path, args: &[&OsStr]) -> Result<(), String> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .creation_flags(crate::server::creation_flags(true))
            .spawn()
            .map_err(|e| e.to_string())?;
        let start = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if start.elapsed() < WAIT => std::thread::sleep(Duration::from_millis(50)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("no answer in time".into());
                }
            }
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(())
        } else {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            Err(if err.is_empty() { format!("exit code {:?}", out.status.code()) } else { err })
        }
    }

    /// schtasks by its full path, never one found on a PATH.
    fn schtasks(args: &[&OsStr]) -> Result<(), String> {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        run(&std::path::Path::new(&root).join("System32").join("schtasks.exe"), args)
    }

    fn user_name() -> Result<String, String> {
        std::env::var("USERNAME").map_err(|e| e.to_string())
    }

    fn current_user_sid() -> Option<String> {
        use ::windows::core::PWSTR;
        use ::windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
        use ::windows::Win32::Security::Authorization::ConvertSidToStringSidW;
        use ::windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
        use ::windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        // SAFETY: plain Win32 calls on this process's own token; the buffer is 8-byte aligned and as long as asked.
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
            let mut len = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut len);
            let mut buf = vec![0u64; (len as usize).div_ceil(8).max(1)];
            let got = GetTokenInformation(token, TokenUser, Some(buf.as_mut_ptr().cast()), len, &mut len);
            let _ = CloseHandle(token);
            got.ok()?;
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut text = PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut text).ok()?;
            let sid = text.to_string().ok();
            let _ = LocalFree(Some(HLOCAL(text.0.cast())));
            sid
        }
    }

    /// Makes the task for the first account Task Scheduler accepts; Ok says which one.
    pub fn create_task() -> Result<&'static str, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let name = user_name()?;
        let folder = exe.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        let task = task_name(&name);
        // A file in the temp folder, removed again whatever schtasks says.
        let file = std::env::temp_dir().join(format!("brainai-login-task-{}.xml", std::process::id()));
        let mut last = Err("no account to run the task as".to_string());
        for (who, user) in identities(current_user_sid(), std::env::var("USERDOMAIN").ok(), &name) {
            let xml = task_xml(&user, &exe.to_string_lossy(), crate::HIDDEN_ARG, &folder);
            std::fs::write(&file, utf16_le_with_bom(&xml)).map_err(|e| e.to_string())?;
            last = schtasks(&["/Create".as_ref(), "/TN".as_ref(), task.as_ref(), "/XML".as_ref(), file.as_os_str(), "/F".as_ref()]).map(|_| who);
            if last.is_ok() {
                break;
            }
        }
        let _ = std::fs::remove_file(&file);
        last
    }

    pub fn delete_task() {
        if let Ok(name) = user_name() {
            let _ = schtasks(&["/Delete".as_ref(), "/TN".as_ref(), task_name(&name).as_ref(), "/F".as_ref()]);
        }
    }

    pub fn task_exists() -> bool {
        user_name().map(|n| schtasks(&["/Query".as_ref(), "/TN".as_ref(), task_name(&n).as_ref()]).is_ok()).unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WHOLE: &str = "<?xml version=\"1.0\" encoding=\"UTF-16\"?>
<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>S-1-5-21-1-2-3-1001</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id=\"Author\">
      <UserId>S-1-5-21-1-2-3-1001</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context=\"Author\">
    <Exec>
      <Command>C:\\Apps\\BrainAI\\brainai.exe</Command>
      <Arguments>--hidden</Arguments>
      <WorkingDirectory>C:\\Apps\\BrainAI</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
";

    #[test]
    fn the_task_definition_is_exactly_this() {
        assert_eq!(task_xml("S-1-5-21-1-2-3-1001", r"C:\Apps\BrainAI\brainai.exe", "--hidden", r"C:\Apps\BrainAI"), WHOLE);
    }

    #[test]
    fn reserved_characters_in_the_user_and_the_path_are_escaped() {
        let x = task_xml(r#"PC\O'Brien & <Co> "x""#, r#"C:\A&B\<it's> "q"\brainai.exe"#, "--hidden", r"C:\A&B");
        assert!(x.contains("<UserId>PC\\O&apos;Brien &amp; &lt;Co&gt; &quot;x&quot;</UserId>"));
        assert!(x.contains(r"<Command>C:\A&amp;B\&lt;it&apos;s&gt; &quot;q&quot;\brainai.exe</Command>"));
        assert!(x.contains(r"<WorkingDirectory>C:\A&amp;B</WorkingDirectory>"));
        assert!(!x.contains("O'Brien"));
    }

    #[test]
    fn the_file_is_utf16_le_with_a_byte_order_mark() {
        assert_eq!(utf16_le_with_bom("a\u{e9}"), vec![0xFF, 0xFE, b'a', 0x00, 0xE9, 0x00]);
    }

    #[test]
    fn the_account_is_tried_by_sid_then_by_domain_and_name_then_by_name() {
        let sid = Some("S-1-5-21-1".to_string());
        assert_eq!(identities(sid.clone(), Some("PC".into()), "Jo"), vec![("SID", "S-1-5-21-1".to_string()), ("domain and name", r"PC\Jo".to_string())]);
        assert_eq!(identities(None, Some("PC".into()), "Jo"), vec![("domain and name", r"PC\Jo".to_string())]);
        assert_eq!(identities(sid, Some(String::new()), "Jo"), vec![("SID", "S-1-5-21-1".to_string()), ("name", "Jo".to_string())]);
        assert_eq!(identities(None, None, "Jo"), vec![("name", "Jo".to_string())]);
    }

    #[test]
    fn the_task_name_is_per_user() {
        assert_eq!(task_name("Jo"), r"\BrainAI\Start at login (Jo)");
        assert_ne!(task_name("Jo"), task_name("Al"));
    }

    #[test]
    fn a_made_task_replaces_the_run_key_and_a_failed_one_falls_back_to_it() {
        assert_eq!(entry_after(true), Entry::Task);
        assert_eq!(entry_after(false), Entry::RunKey);
    }

    #[test]
    fn start_at_login_is_on_when_either_entry_exists() {
        assert!(enabled_from(|| true, || unreachable!()));
        assert!(enabled_from(|| false, || true));
        assert!(!enabled_from(|| false, || false));
    }

    #[test]
    fn the_log_line_says_which_entry_was_used_and_why() {
        assert_eq!(log_text(Ok("SID")), "Start at login: scheduled task (by SID).");
        assert_eq!(log_text(Err("ERROR: Access is denied.\r\nmore")), "Start at login: Run key (Task Scheduler said: ERROR: Access is denied.).");
    }
}
