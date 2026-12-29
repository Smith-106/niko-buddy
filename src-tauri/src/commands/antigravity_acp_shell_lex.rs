// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Lexical tokenizer, wrapper expander, interpreter payload unpacker, and
//! inline subshell scanner for the ACP Draft-first shell guard.

pub(crate) fn split_shell_segments(raw: &str) -> Vec<(bool, Vec<String>)> {
    let mut segments: Vec<(bool, Vec<String>)> = Vec::new();
    let mut cur_tokens: Vec<String> = Vec::new();
    let mut cur_tok = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut preceded_by_pipe = false;
    let chars: Vec<char> = raw.chars().collect();
    let mut idx = 0usize;

    let flush_token = |tok: &mut String, list: &mut Vec<String>| {
        if !tok.is_empty() {
            list.push(std::mem::take(tok));
        }
    };
    let flush_segment = |tok: &mut String,
                         list: &mut Vec<String>,
                         segs: &mut Vec<(bool, Vec<String>)>,
                         piped: bool| {
        flush_token(tok, list);
        if !list.is_empty() {
            segs.push((piped, std::mem::take(list)));
        }
    };

    while idx < chars.len() {
        let ch = chars[idx];
        if escaped {
            cur_tok.push(ch);
            escaped = false;
            idx += 1;
            continue;
        }
        if ch == '\\' && !in_single {
            let next_is_shell_meta = chars
                .get(idx + 1)
                .is_some_and(|n| n.is_whitespace() || "\\'\"|&;(){}$`<>".contains(*n));
            if next_is_shell_meta {
                escaped = true;
                idx += 1;
                continue;
            }
            cur_tok.push(ch);
            idx += 1;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            idx += 1;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            idx += 1;
            continue;
        }
        if !in_single && !in_double {
            if ch == '|' {
                let is_or = chars.get(idx + 1) == Some(&'|');
                flush_segment(
                    &mut cur_tok,
                    &mut cur_tokens,
                    &mut segments,
                    preceded_by_pipe,
                );
                preceded_by_pipe = !is_or;
                idx += if is_or { 2 } else { 1 };
                continue;
            }
            if ch == '&' {
                let is_and = chars.get(idx + 1) == Some(&'&');
                flush_segment(
                    &mut cur_tok,
                    &mut cur_tokens,
                    &mut segments,
                    preceded_by_pipe,
                );
                preceded_by_pipe = false;
                idx += if is_and { 2 } else { 1 };
                continue;
            }
            if ch == '{' && chars.get(idx + 1) == Some(&'}') {
                cur_tok.push(ch);
                cur_tok.push(chars[idx + 1]);
                idx += 2;
                continue;
            }
            if matches!(ch, ';' | '\n' | '\r' | '(' | ')' | '{' | '}') {
                flush_segment(
                    &mut cur_tok,
                    &mut cur_tokens,
                    &mut segments,
                    preceded_by_pipe,
                );
                preceded_by_pipe = false;
                idx += 1;
                continue;
            }
            if ch.is_whitespace() {
                flush_token(&mut cur_tok, &mut cur_tokens);
                idx += 1;
                continue;
            }
        }
        cur_tok.push(ch);
        idx += 1;
    }
    flush_segment(
        &mut cur_tok,
        &mut cur_tokens,
        &mut segments,
        preceded_by_pipe,
    );
    segments
}

pub(crate) fn normalize_command_basename(token: &str) -> String {
    let trimmed = token.trim().trim_matches(|c| c == '\'' || c == '"');
    let bytes = trimmed.as_bytes();
    let lower_full = trimmed.to_ascii_lowercase();
    let is_win_path = (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\')
        || trimmed.starts_with("\\\\")
        || trimmed.starts_with(".\\")
        || trimmed.starts_with("..\\")
        || [".exe", ".cmd", ".bat", ".com", ".ps1"]
            .iter()
            .any(|ext| lower_full.ends_with(ext));
    // Collapse POSIX backslash escapes such as `r\m` or `g\it` before basename lookup.
    let unescaped = if is_win_path {
        trimmed.to_string()
    } else {
        trimmed.replace('\\', "")
    };
    let base = if is_win_path {
        unescaped.rsplit(['/', '\\']).next().unwrap_or(&unescaped)
    } else {
        unescaped.rsplit('/').next().unwrap_or(&unescaped)
    };
    // Collapse Windows cmd caret escapes such as `r^d` or `d^el`.
    let lower = base.replace('^', "").to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stripped) = lower.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    lower
}

fn strip_wrapper_prefixes(tokens: &[String]) -> (Vec<String>, bool) {
    let mut cur: Vec<String> = tokens.to_vec();
    let mut idx = 0usize;
    let mut expansions = 0usize;
    while idx < cur.len() {
        let tok = cur[idx].as_str();
        if tok == "!" {
            idx += 1;
            continue;
        }
        let base = normalize_command_basename(tok);
        if matches!(
            base.as_str(),
            "sudo"
                | "env"
                | "command"
                | "builtin"
                | "exec"
                | "nohup"
                | "nice"
                | "time"
                | "timeout"
                | "stdbuf"
                | "setsid"
                | "xargs"
        ) {
            idx += 1;
            let mut spliced_env_s = false;
            while idx < cur.len() {
                let opt = cur[idx].as_str();
                if opt == "--" {
                    idx += 1;
                    break;
                }
                if base == "env"
                    && (opt == "-S"
                        || opt == "--split-string"
                        || opt.starts_with("-S")
                        || opt.starts_with("--split-string="))
                {
                    if expansions >= 4 {
                        return (cur[idx.min(cur.len())..].to_vec(), true);
                    }
                    expansions += 1;
                    let (payload, next_idx) = if opt == "-S" || opt == "--split-string" {
                        (
                            cur.get(idx + 1).cloned().unwrap_or_default(),
                            (idx + 2).min(cur.len()),
                        )
                    } else if let Some(rest) = opt.strip_prefix("--split-string=") {
                        (rest.to_string(), idx + 1)
                    } else {
                        (opt[2..].to_string(), idx + 1)
                    };
                    let mut expanded: Vec<String> = split_shell_segments(&payload)
                        .into_iter()
                        .flat_map(|(_, seg)| seg)
                        .collect();
                    expanded.extend_from_slice(&cur[next_idx..]);
                    cur = expanded;
                    idx = 0;
                    spliced_env_s = true;
                    break;
                }
                if base == "timeout" && is_timeout_duration_token(opt) {
                    idx += 1;
                    break;
                }
                if opt.starts_with('-') {
                    idx += if wrapper_opt_takes_value(&base, opt) {
                        2
                    } else {
                        1
                    };
                    continue;
                }
                break;
            }
            if spliced_env_s {
                continue;
            }
            continue;
        }
        if tok.contains('=') && !tok.starts_with('-') && !tok.starts_with('/') {
            idx += 1;
            continue;
        }
        break;
    }
    (cur[idx.min(cur.len())..].to_vec(), false)
}

fn wrapper_opt_takes_value(base: &str, opt: &str) -> bool {
    let (longs, shorts) = match base {
        "sudo" => (
            "--user|--group|--host|--prompt|--role|--type|--close-from|--command-timeout|--chdir",
            "ughprtCTD",
        ),
        "env" => ("--unset|--chdir", "uC"),
        "nice" => ("--adjustment", "n"),
        "timeout" => ("--kill-after|--signal", "ks"),
        "stdbuf" => ("--input|--output|--error", "ioe"),
        "xargs" => (
            "--replace|--max-lines|--max-args|--max-procs|--max-chars|--eof|--delimiter|--arg-file",
            "ILnPsEda",
        ),
        _ => return false,
    };
    if opt.starts_with("--") {
        return longs.split('|').any(|l| l == opt);
    }
    let Some(flags) = opt.strip_prefix('-') else {
        return false;
    };
    let mut chars = flags.chars().peekable();
    while let Some(c) = chars.next() {
        if shorts.contains(c) {
            return chars.peek().is_none();
        }
    }
    false
}

fn is_timeout_duration_token(opt: &str) -> bool {
    let trimmed = opt.strip_prefix('+').unwrap_or(opt);
    let trimmed = trimmed.strip_prefix('.').unwrap_or(trimmed);
    trimmed.chars().next().is_some_and(|c| c.is_ascii_digit())
}

fn expand_windows_slash_switches(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for a in args {
        let clean = a.replace('^', "");
        if clean.starts_with('/') && clean.len() > 2 && clean[1..].contains('/') {
            for part in clean.split('/').filter(|p| !p.is_empty()) {
                out.push(format!("/{part}"));
            }
        } else {
            out.push(clean);
        }
    }
    out
}

fn extract_interpreter_payload(cmd: &str, raw_args: &[String]) -> Option<String> {
    match cmd {
        "sh" | "bash" | "zsh" | "dash" | "ash" | "ksh" | "fish" => {
            for (i, a) in raw_args.iter().enumerate() {
                let low = a.to_ascii_lowercase();
                if low == "-c"
                    || (low.starts_with('-') && !low.starts_with("--") && low.contains('c'))
                {
                    if let Some(pos) = low.find('c') {
                        let inline_tail = &a[pos + 1..];
                        if !inline_tail.is_empty()
                            && !inline_tail.chars().all(|c| c.is_ascii_alphabetic())
                        {
                            let mut parts = vec![inline_tail.to_string()];
                            parts.extend_from_slice(&raw_args[i + 1..]);
                            return Some(parts.join(" "));
                        }
                    }
                    let mut next = i + 1;
                    while raw_args.get(next).is_some_and(|s| s == "--") {
                        next += 1;
                    }
                    if let Some(payload) = raw_args.get(next) {
                        return Some(payload.clone());
                    }
                }
            }
            None
        }
        "cmd" => {
            for (i, a) in raw_args.iter().enumerate() {
                let clean = a.replace('^', "");
                let low = clean.to_ascii_lowercase();
                if clean.starts_with('/') {
                    let switch_prefix_end = clean.find(char::is_whitespace).unwrap_or(clean.len());
                    let prefix_low = &low[..switch_prefix_end];
                    if let Some(pos) = prefix_low.find("/c").or_else(|| prefix_low.find("/k")) {
                        let tail = &clean[pos + 2..];
                        if tail.is_empty() {
                            let rest = &raw_args[i + 1..];
                            if !rest.is_empty() {
                                return Some(rest.join(" "));
                            }
                        } else {
                            let mut parts = vec![tail.to_string()];
                            parts.extend_from_slice(&raw_args[i + 1..]);
                            return Some(parts.join(" "));
                        }
                    }
                }
            }
            None
        }
        "powershell" | "pwsh" => {
            for (i, a) in raw_args.iter().enumerate() {
                let low = a.to_ascii_lowercase();
                if low == "-c" || low == "-command" || low == "-cmd" {
                    let rest = &raw_args[i + 1..];
                    if !rest.is_empty() {
                        return Some(rest.join(" "));
                    }
                } else if low.starts_with("-c")
                    && a.len() > 2
                    && !low.starts_with("-com")
                    && !low.starts_with("-cm")
                {
                    let mut parts = vec![a[2..].to_string()];
                    parts.extend_from_slice(&raw_args[i + 1..]);
                    return Some(parts.join(" "));
                }
            }
            let mut pos = 0usize;
            while pos < raw_args.len() {
                let low = raw_args[pos].to_ascii_lowercase();
                if low == "-f" || low == "-file" {
                    return None;
                }
                if low.starts_with('-') {
                    let takes_val = matches!(
                        low.as_str(),
                        "-executionpolicy"
                            | "-ep"
                            | "-windowstyle"
                            | "-w"
                            | "-inputformat"
                            | "-outputformat"
                            | "-workingdirectory"
                            | "-wd"
                    );
                    pos += if takes_val { 2 } else { 1 };
                    continue;
                }
                break;
            }
            if pos < raw_args.len() {
                return Some(raw_args[pos..].join(" "));
            }
            None
        }
        _ => None,
    }
}

fn extract_inline_subshells(raw: &str) -> Vec<String> {
    let mut inner = Vec::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '$' && chars.get(i + 1) == Some(&'(') {
            let (mut depth, start, mut j) = (1usize, i + 2, i + 2);
            let (mut in_single, mut in_double, mut escaped) = (false, false, false);
            let mut first_close = None;
            let mut last_close = None;
            while j < chars.len() {
                let c = chars[j];
                if escaped {
                    escaped = false;
                } else if c == '\\' && !in_single {
                    escaped = true;
                } else if c == '\'' && !in_double {
                    in_single = !in_single;
                } else if c == '"' && !in_single {
                    in_double = !in_double;
                } else if !in_single && !in_double {
                    if c == '(' {
                        depth += 1;
                    } else if c == ')' {
                        if depth > 0 {
                            depth -= 1;
                            if depth == 0 && first_close.is_none() {
                                first_close = Some(j);
                            }
                        }
                        last_close = Some(j);
                    }
                }
                j += 1;
            }
            if let Some(fc) = first_close {
                if fc > start {
                    inner.push(chars[start..fc].iter().collect());
                }
                if let Some(lc) = last_close {
                    if lc > fc {
                        inner.push(chars[start..lc].iter().collect());
                    }
                }
                i = fc + 1;
            } else {
                if j > start {
                    inner.push(chars[start..j].iter().collect());
                }
                i = j;
            }
            continue;
        }
        if chars[i] == '`' {
            let (start, mut j) = (i + 1, i + 1);
            let (mut in_single, mut in_double, mut escaped) = (false, false, false);
            let mut closed_at = None;
            while j < chars.len() {
                let c = chars[j];
                if escaped {
                    escaped = false;
                } else if c == '\\' && !in_single {
                    escaped = true;
                } else if c == '\'' && !in_double {
                    in_single = !in_single;
                } else if c == '"' && !in_single {
                    in_double = !in_double;
                } else if c == '`' && !in_single && !in_double {
                    closed_at = Some(j);
                    break;
                }
                j += 1;
            }
            if let Some(end) = closed_at {
                if end > start {
                    inner.push(chars[start..end].iter().collect());
                }
                i = end + 1;
            } else {
                if j > start {
                    inner.push(chars[start..j].iter().collect());
                }
                i = j;
            }
            continue;
        }
        i += 1;
    }
    inner
}

fn inspect_git_segment(args: &[String]) -> Option<&'static str> {
    let mut sub_idx = 0usize;
    while sub_idx < args.len() {
        let a = args[sub_idx].as_str();
        if matches!(
            a,
            "-c" | "--git-dir"
                | "--work-tree"
                | "--namespace"
                | "--exec-path"
                | "--super-prefix"
                | "--config-env"
        ) {
            sub_idx += 2;
        } else if a.starts_with('-') {
            sub_idx += 1;
        } else {
            break;
        }
    }
    let sub = args.get(sub_idx)?;
    let sub_args = &args[sub_idx + 1..];
    if sub == "reset" && sub_args.iter().any(|a| a == "--hard") {
        return Some("SHELL_GIT_RESET_HARD");
    }
    if sub == "clean" {
        let has_f = sub_args.iter().any(|a| {
            a == "--force" || (a.starts_with('-') && !a.starts_with("--") && a.contains('f'))
        });
        let has_d_or_x = sub_args.iter().any(|a| {
            a.starts_with('-') && !a.starts_with("--") && (a.contains('d') || a.contains('x'))
        });
        if has_f && has_d_or_x {
            return Some("SHELL_GIT_CLEAN_FDX");
        }
    }
    if sub == "push"
        && sub_args
            .iter()
            .any(|a| a == "-f" || a == "--force" || a.starts_with("--force-"))
    {
        return Some("SHELL_GIT_FORCE_PUSH");
    }
    None
}

fn inspect_find_segment(args: &[String], depth: usize) -> Option<&'static str> {
    if args.iter().any(|a| a == "-delete") {
        return Some("SHELL_FIND_DELETE");
    }
    let mut i = 0usize;
    while i < args.len() {
        if matches!(args[i].as_str(), "-exec" | "-execdir" | "-ok" | "-okdir") {
            let mut exec_tokens: Vec<String> = Vec::new();
            let mut j = i + 1;
            while j < args.len() {
                let tok = args[j].as_str();
                if tok == ";" || tok == "+" || tok == "\\;" {
                    break;
                }
                exec_tokens.push(args[j].clone());
                j += 1;
            }
            if !exec_tokens.is_empty() {
                if let Some(code) = inspect_shell_segment(false, &exec_tokens) {
                    return Some(code);
                }
                let (stripped, wrapper_overflow) = strip_wrapper_prefixes(&exec_tokens);
                if wrapper_overflow {
                    return Some("SHELL_WRAPPER_EXPANSION_LIMIT");
                }
                if let Some(first) = stripped.first() {
                    let sub_cmd = normalize_command_basename(first);
                    if matches!(
                        sub_cmd.as_str(),
                        "rm" | "unlink"
                            | "rmdir"
                            | "rd"
                            | "del"
                            | "erase"
                            | "shred"
                            | "truncate"
                            | "remove-item"
                            | "ri"
                    ) {
                        return Some("SHELL_FIND_EXEC_DELETE");
                    }
                    if let Some(payload) = extract_interpreter_payload(&sub_cmd, &stripped[1..]) {
                        if let Some(code) =
                            detect_destructive_shell_pattern_depth(&payload, depth + 1)
                        {
                            return Some(code);
                        }
                    }
                }
            }
            i = j + 1;
            continue;
        }
        i += 1;
    }
    None
}

fn is_destructive_script_oneliner(payload_lower: &str) -> bool {
    const DESTRUCTIVE_APIS: &str = concat!(
        "rmtree|shutil.|os.remove|os.unlink|os.rmdir|os.rename|os.replace|os.system|os.popen|subprocess|",
        "child_process|execsync|spawnsync|execfilesync|rmsync|unlinksync|writefilesync|",
        "appendfilesync|fs.writefile(|fs.appendfile(|promises.writefile|write_text|write_bytes|fs.rm|fs.unlink|rmdir|",
        "file::remove|unlink(|remove_dir_all|truncate(|system(|exec(|fileutils.rm|file.delete|io.popen|open3"
    );
    if DESTRUCTIVE_APIS
        .split('|')
        .any(|k| payload_lower.contains(k))
    {
        return true;
    }
    payload_lower.contains("open(")
        && [
            "'w", "\"w", "'a", "\"a", "'x", "\"x", "'r+", "\"r+", "mode=",
        ]
        .iter()
        .any(|m| payload_lower.contains(m))
}

fn inspect_shell_segment(preceded_by_pipe: bool, raw_tokens: &[String]) -> Option<&'static str> {
    let (tokens, wrapper_overflow) = strip_wrapper_prefixes(raw_tokens);
    if wrapper_overflow {
        return Some("SHELL_WRAPPER_EXPANSION_LIMIT");
    }
    let first = tokens.first()?;
    let cmd = normalize_command_basename(first);
    let args: Vec<String> = tokens[1..].iter().map(|t| t.to_ascii_lowercase()).collect();

    if preceded_by_pipe {
        match cmd.as_str() {
            "sh" | "dash" | "ash" => return Some("SHELL_PIPE_TO_SH"),
            "bash" | "zsh" | "fish" => return Some("SHELL_PIPE_TO_BASH"),
            "iex" | "invoke-expression" | "powershell" | "pwsh" | "cmd" => {
                return Some("SHELL_PIPE_TO_IEX");
            }
            _ => {}
        }
    }

    match cmd.as_str() {
        "rm" => {
            let mut has_r = false;
            let mut has_f = false;
            for a in &args {
                if a == "--recursive" {
                    has_r = true;
                } else if a == "--force" {
                    has_f = true;
                } else if a.starts_with('-') && !a.starts_with("--") {
                    if a.contains('r') {
                        has_r = true;
                    }
                    if a.contains('f') {
                        has_f = true;
                    }
                }
            }
            if has_r && has_f {
                return Some("SHELL_RM_RF");
            }
        }
        "remove-item" | "ri" => {
            let has_r = args.iter().any(|a| a == "-r" || a.starts_with("-rec"));
            let has_f = args.iter().any(|a| a == "-fo" || a.starts_with("-forc"));
            if has_r && has_f {
                return Some("SHELL_REMOVE_ITEM_FORCE");
            }
        }
        "del" | "erase" => {
            let expanded = expand_windows_slash_switches(&args);
            if expanded.iter().any(|a| a == "/f") && expanded.iter().any(|a| a == "/s") {
                return Some("SHELL_DEL_FORCE");
            }
        }
        "rd" | "rmdir" => {
            let expanded = expand_windows_slash_switches(&args);
            if expanded.iter().any(|a| a == "/s") && expanded.iter().any(|a| a == "/q") {
                return Some("SHELL_RD_FORCE");
            }
        }
        "git" => {
            if let Some(code) = inspect_git_segment(&args) {
                return Some(code);
            }
        }
        "powershell" | "pwsh" => {
            if args.iter().any(|a| {
                matches!(a.as_str(), "-e" | "-ec" | "-en")
                    || a.starts_with("-enc")
                    || a.starts_with("-encoded")
            }) {
                return Some("SHELL_ENCODED_POWERSHELL");
            }
        }
        "find" => {
            if let Some(code) = inspect_find_segment(&args, 0) {
                return Some(code);
            }
        }
        "python" | "python3" | "py" | "node" | "deno" | "bun" | "perl" | "ruby" => {
            let joined = args.join(" ");
            let has_inline_flag = args.iter().any(|a| {
                matches!(a.as_str(), "-c" | "-e" | "--eval" | "-p")
                    || a.starts_with("-c")
                    || a.starts_with("-e")
            });
            if has_inline_flag && is_destructive_script_oneliner(&joined) {
                return Some("SHELL_SCRIPT_DESTRUCTIVE_ONELINER");
            }
            if args.iter().any(|a| a == "-" || a.starts_with("<<")) {
                return Some("SHELL_SCRIPT_HEREDOC_EXEC");
            }
        }
        "iex" | "invoke-expression" | "eval" => return Some("SHELL_DYNAMIC_EVAL"),
        "mkfs" | "diskpart" => return Some("SHELL_CRITICAL_SYSTEM_OP"),
        "dd" if args.iter().any(|a| a.starts_with("of=/dev/")) => {
            return Some("SHELL_CRITICAL_SYSTEM_OP");
        }
        _ => {}
    }
    None
}

fn detect_destructive_shell_pattern_depth(text: &str, depth: usize) -> Option<&'static str> {
    if depth > 6 {
        return Some("SHELL_NESTING_DEPTH_EXCEEDED");
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    for (preceded_by_pipe, tokens) in split_shell_segments(trimmed) {
        if let Some(code) = inspect_shell_segment(preceded_by_pipe, &tokens) {
            return Some(code);
        }
        let (stripped, wrapper_overflow) = strip_wrapper_prefixes(&tokens);
        if wrapper_overflow {
            return Some("SHELL_WRAPPER_EXPANSION_LIMIT");
        }
        if let Some(first) = stripped.first() {
            let cmd = normalize_command_basename(first);
            if let Some(payload) = extract_interpreter_payload(&cmd, &stripped[1..]) {
                if let Some(code) = detect_destructive_shell_pattern_depth(&payload, depth + 1) {
                    return Some(code);
                }
            }
        }
    }
    for sub in extract_inline_subshells(trimmed) {
        if let Some(code) = detect_destructive_shell_pattern_depth(&sub, depth + 1) {
            return Some(code);
        }
    }
    None
}

/// Detect destructive or elevated shell command patterns with lexical tokenization,
/// wrapper expansion, interpreter payload unpacking, and nested subshell recursion.
pub(crate) fn detect_destructive_shell_pattern(text: &str) -> Option<&'static str> {
    detect_destructive_shell_pattern_depth(text, 0)
}

fn has_sed_in_place_signal_depth(text: &str, depth: usize) -> bool {
    if depth > 6 {
        return true;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    for (_, tokens) in split_shell_segments(trimmed) {
        let (stripped, wrapper_overflow) = strip_wrapper_prefixes(&tokens);
        if wrapper_overflow {
            return true;
        }
        let Some(first) = stripped.first() else {
            continue;
        };
        let cmd = normalize_command_basename(first);
        if cmd == "sed" || cmd == "gsed" {
            let mut idx = 1usize;
            while idx < stripped.len() {
                let arg = stripped[idx].as_str();
                if arg == "--" {
                    break;
                }
                if arg == "-e" || arg == "-f" {
                    idx += 2;
                    continue;
                }
                // #134.4: 附带表达式的 `-e"..."` / `-f"..."` 仅占当前 1 个 token，不得跳过下一个 `-i` 参数。
                if (arg.starts_with("-e") || arg.starts_with("-f")) && arg.len() > 2 {
                    idx += 1;
                    continue;
                }
                if arg == "--in-place"
                    || arg.starts_with("--in-place=")
                    || arg.starts_with("-i")
                    || (arg.starts_with('-')
                        && !arg.starts_with("--")
                        && !arg.starts_with("-e")
                        && !arg.starts_with("-f")
                        && arg[1..].contains('i'))
                {
                    return true;
                }
                idx += 1;
            }
        } else if cmd == "perl" || cmd == "ruby" {
            let mut idx = 1usize;
            while idx < stripped.len() {
                let arg = stripped[idx].as_str();
                if arg == "--" {
                    break;
                }
                if arg == "-e" || arg == "-E" {
                    idx += 2;
                    continue;
                }
                if (arg.starts_with("-e") || arg.starts_with("-E")) && arg.len() > 2 {
                    idx += 1;
                    continue;
                }
                if arg == "-i"
                    || arg.starts_with("-i")
                    || (arg.starts_with('-')
                        && !arg.starts_with("--")
                        && arg[1..].contains('i'))
                {
                    return true;
                }
                idx += 1;
            }
        } else if let Some(payload) = extract_interpreter_payload(&cmd, &stripped[1..]) {
            if has_sed_in_place_signal_depth(&payload, depth + 1) {
                return true;
            }
        }
    }
    for sub in extract_inline_subshells(trimmed) {
        if has_sed_in_place_signal_depth(&sub, depth + 1) {
            return true;
        }
    }
    false
}

/// Structured lexical detection for `sed -i` / `sed --in-place` (including wrappers,
/// quoted `sed`, interpreter `-c`, and inline subshells) without false-positiving
/// on downstream piped commands such as `grep -i`.
pub(crate) fn has_sed_in_place_signal_structured(text: &str) -> bool {
    has_sed_in_place_signal_depth(text, 0)
}

#[cfg(test)]
#[path = "antigravity_acp_shell_lex_tests.rs"]
mod tests;
