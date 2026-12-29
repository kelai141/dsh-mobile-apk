//! Shell admission is native-owned. Display actions use the typed screen tools.
//! This lexer deliberately rejects runtime expansion in the Shizuku query channel.

pub fn bounded(command: &str) -> bool {
    !command.trim().is_empty() && command.len() <= 16_384 && !command.contains('\0')
}

fn segments(command: &str) -> Option<Vec<Vec<String>>> {
    let mut result = Vec::new();
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut escaped = false;
    for ch in command.chars() {
        if escaped { word.push(ch); escaped = false; continue; }
        if ch == '\\' && quote != Some('\'') { escaped = true; continue; }
        if quote == Some(ch) { quote = None; continue; }
        if quote.is_none() && matches!(ch, '\'' | '"') { quote = Some(ch); continue; }
        if quote != Some('\'') && matches!(ch, '$' | '`') { return None; }
        if quote.is_none() {
            if matches!(ch, '<' | '>' | '(' | ')' | '{' | '}' | '\n' | '\r') { return None; }
            if ch.is_whitespace() || matches!(ch, ';' | '|' | '&') {
                if !word.is_empty() { words.push(std::mem::take(&mut word)); }
                if matches!(ch, ';' | '|' | '&') && !words.is_empty() {
                    result.push(std::mem::take(&mut words));
                }
                continue;
            }
        }
        word.push(ch);
    }
    if quote.is_some() || escaped { return None; }
    if !word.is_empty() { words.push(word); }
    if !words.is_empty() { result.push(words); }
    (!result.is_empty()).then_some(result)
}

pub fn shizuku_query(command: &str) -> bool {
    if !bounded(command) { return false; }
    let Some(parts) = segments(command) else { return false; };
    parts.iter().all(|argv| {
        let head = argv[0].strip_prefix("/system/bin/").unwrap_or(&argv[0]);
        let args: Vec<_> = argv.iter().skip(1).map(String::as_str).collect();
        match head {
            "id" | "whoami" | "uname" | "uptime" | "date" | "getprop" | "ls" | "stat" |
            "cat" | "head" | "tail" | "wc" | "cut" | "sort" | "uniq" | "tr" | "grep" |
            "egrep" | "fgrep" | "df" | "du" | "ps" | "pidof" | "printenv" | "echo" => true,
            "find" => !args.iter().any(|arg| matches!(*arg, "-exec" | "-execdir" | "-ok" | "-okdir" | "-delete" | "-fprint" | "-fprintf" | "-fls")),
            "logcat" => args.contains(&"-d") && !args.iter().any(|arg| matches!(*arg, "-c" | "-f" | "--clear" | "--file")),
            "dumpsys" => dumpsys_query_allowed(&args),
            "pm" => matches!(args.first(), Some(&"list") | Some(&"path") | Some(&"dump")),
            "settings" => matches!(args.first(), Some(&"get") | Some(&"list")),
            "wm" => matches!(args.as_slice(), ["size"] | ["density"] | ["help"]),
            "cmd" => matches!(args.as_slice(), ["package", "list", ..] | ["package", "path", ..] | ["appops", "get", ..]),
            _ => false,
        }
    })
}

enum DumpsysTarget<'a> {
    ListOnly,
    Service(&'a str, &'a [&'a str]),
}

fn parse_dumpsys<'a>(args: &'a [&'a str]) -> Option<DumpsysTarget<'a>> {
    let mut i = 0usize;
    let mut list_only = false;
    while i < args.len() {
        let arg = args[i];
        if arg == "-l" {
            list_only = true;
            i += 1;
        } else if arg == "--pid" || arg == "--thread" {
            i += 1;
        } else if matches!(arg, "-t" | "-T") {
            let value = args.get(i + 1)?;
            value.parse::<u32>().ok()?;
            i += 2;
        } else if let Some(value) = arg.strip_prefix("-t").or_else(|| arg.strip_prefix("-T")) {
            value.parse::<u32>().ok()?;
            i += 1;
        } else if arg.starts_with('-') {
            return None;
        } else {
            if list_only {
                return None;
            }
            return Some(DumpsysTarget::Service(arg, &args[i + 1..]));
        }
    }
    list_only.then_some(DumpsysTarget::ListOnly)
}

fn dumpsys_safe_non_display_service(service: &str) -> bool {
    matches!(service, "package" | "battery" | "meminfo" | "cpuinfo" | "power" | "connectivity" | "wifi")
}

fn dumpsys_allowed_service(service: &str) -> bool {
    dumpsys_safe_non_display_service(service)
        || matches!(
            service,
            "activity" | "window" | "display" | "input" | "input_method" | "notification" | "accessibility" | "SurfaceFlinger"
        )
}

fn dumpsys_query_allowed(args: &[&str]) -> bool {
    match parse_dumpsys(args) {
        Some(DumpsysTarget::ListOnly) => true,
        Some(DumpsysTarget::Service(service, rest)) => {
            dumpsys_allowed_service(service)
                && !rest.iter().any(|arg| {
                    let name = arg.split('=').next().unwrap_or(arg);
                    matches!(name, "--enable" | "--disable" | "--reset" | "--write" | "--proto" | "--skip")
                })
                && rest.iter().all(|arg| {
                    arg.starts_with('-')
                        || arg.parse::<u32>().is_ok()
                        || matches!(*arg, "activities" | "processes" | "services" | "windows")
                        || dumpsys_allowed_service(arg)
                })
        }
        None => false,
    }
}

pub fn reads_display(command: &str) -> bool {
    segments(command).is_none_or(|parts| parts.iter().any(|argv| {
        if !argv[0].ends_with("dumpsys") {
            return false;
        }
        let args: Vec<_> = argv.iter().skip(1).map(String::as_str).collect();
        match parse_dumpsys(&args) {
            Some(DumpsysTarget::ListOnly) => false,
            Some(DumpsysTarget::Service(service, _)) => !dumpsys_safe_non_display_service(service),
            None => true,
        }
    }))
}

/// Termux remains an application-UID channel. Preserve its existing danger floor.
pub fn termux(command: &str) -> bool {
    if !bounded(command) { return false; }
    let lower = command.to_ascii_lowercase();
    let words: Vec<_> = lower.split(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, '/' | '.' | '-' | '_')).filter(|word| !word.is_empty()).collect();
    if words.iter().any(|word| matches!(*word, "mkfs" | "mkfs.ext4" | "mkfs.ext2" | "mkfs.f2fs" | "mkfs.xfs" |
        "reboot" | "shutdown" | "poweroff" | "halt" | "wipe" | "wipefs" | "wipeall")) { return false; }
    if words.windows(2).any(|pair| pair == ["pm", "uninstall"] || pair == ["svc", "power"] || pair == ["svc", "netd"] || pair == ["svc", "crypto"]) { return false; }
    if lower.contains("of=/dev/") || lower.contains("of=/system/") || lower.contains(":(){") || lower.contains(": () {") { return false; }
    !words.windows(3).any(|part| part[0] == "rm" && part[1].starts_with('-') && part[1].contains('r') &&
        matches!(part[2], "/" | "/system" | "/data" | "/dev"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queries_preserve_system_inspection_without_a_shell_escape() {
        for command in ["getprop", "dumpsys activity activities | grep mResumedActivity", "pm list packages -3", "settings get secure default_input_method", "logcat -d -t 50", "ls /sdcard", "cat /proc/meminfo", "wm size", "find /sdcard -name '*.txt'"] {
            assert!(shizuku_query(command), "{command}");
        }
        for command in ["settings put global wifi_on 1", "echo x; reboot", "id; sh -c 'input tap 1 2'", "cat $(id)", "find /sdcard -exec rm {} ;", "dumpsys battery set level 3", "logcat -d -f /sdcard/a", "input tap 1 2", "screencap -p", "wm size 100x100", "cat /proc/meminfo > /sdcard/a"] {
            assert!(!shizuku_query(command), "{command}");
        }
    }
    #[test]
    fn dumpsys_requires_explicit_service_and_marks_display_or_unscoped_reads() {
        for allowed in ["dumpsys battery", "dumpsys -t 10 meminfo", "dumpsys -t10 battery", "dumpsys -l", "dumpsys -t 5 -l"] {
            assert!(shizuku_query(allowed), "{allowed}");
            assert!(!reads_display(allowed), "{allowed}");
        }
        for display in ["dumpsys window windows", "dumpsys -t 10 window", "dumpsys display", "dumpsys -t 10 display", "dumpsys activity activities", "dumpsys notification", "dumpsys SurfaceFlinger"] {
            assert!(shizuku_query(display), "{display}");
            assert!(reads_display(display), "{display}");
        }
        for denied in ["dumpsys", "dumpsys -t 10", "dumpsys --skip battery", "dumpsys --skip=battery", "dumpsys --proto battery", "dumpsys -t battery", "dumpsys 1234", "dumpsys -l battery"] {
            assert!(!shizuku_query(denied), "{denied}");
            assert!(reads_display(denied), "{denied}");
        }
    }
    #[test]
    fn termux_and_root_commands_are_bounded() {
        assert!(termux("printf hello; ls"));
        assert!(!termux("echo x; reboot"));
        assert!(!termux("pm uninstall example.app"));
        assert!(!bounded("id\0ignored"));
    }
}
