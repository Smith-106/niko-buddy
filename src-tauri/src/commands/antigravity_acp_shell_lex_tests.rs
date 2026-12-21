// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

use super::{
    detect_destructive_shell_pattern, detect_destructive_shell_pattern_depth,
    expand_windows_slash_switches, extract_inline_subshells, extract_interpreter_payload,
    has_sed_in_place_signal_depth, has_sed_in_place_signal_structured, inspect_find_segment,
    inspect_git_segment, inspect_shell_segment, is_destructive_script_oneliner,
    is_timeout_duration_token, normalize_command_basename, split_shell_segments,
    strip_wrapper_prefixes, wrapper_opt_takes_value,
};

fn vec_str(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn split_shell_segments_handles_quotes_escapes_pipes_and_delimiters() {
    assert!(split_shell_segments("").is_empty());
    assert!(split_shell_segments("   \t\r\n  ").is_empty());

    // 转义元字符 vs 非元字符反斜杠（如 Windows 路径）
    let segs = split_shell_segments(r#"echo a\ b \| c \"d\" \'e\' C:\dir\file"#);
    assert_eq!(segs.len(), 1);
    assert!(!segs[0].0);
    assert_eq!(
        segs[0].1,
        vec!["echo", "a b", "|", "c", "\"d\"", "'e'", r"C:\dir\file"]
    );

    // 单引号与双引号内保留元字符与嵌套引号
    let quoted = split_shell_segments(r#"echo 'a|b;c\d' "e'f\"g" "#);
    assert_eq!(quoted.len(), 1);
    assert_eq!(quoted[0].1, vec!["echo", r"a|b;c\d", "e'f\"g"]);

    // `|` 置位 preceded_by_pipe，`||` / `&&` / `&` / `;` / `\n` / `\r` / `()` / `{}` 正确切段
    let chained =
        split_shell_segments("a | b || c && d & e; f\ng\r\n(h) { i } find . -exec rm {} +");
    assert_eq!(
        chained,
        vec![
            (false, vec_str(&["a"])),
            (true, vec_str(&["b"])),
            (false, vec_str(&["c"])),
            (false, vec_str(&["d"])),
            (false, vec_str(&["e"])),
            (false, vec_str(&["f"])),
            (false, vec_str(&["g"])),
            (false, vec_str(&["h"])),
            (false, vec_str(&["i"])),
            (false, vec_str(&["find", ".", "-exec", "rm", "{}", "+"])),
        ]
    );
}

#[test]
fn normalize_command_basename_handles_windows_posix_and_escapes() {
    assert_eq!(
        normalize_command_basename(r#""C:\Windows\System32\CMD.EXE""#),
        "cmd"
    );
    assert_eq!(
        normalize_command_basename(r"\\srv\share\tools\del.cmd"),
        "del"
    );
    assert_eq!(normalize_command_basename(r".\tool.bat"), "tool");
    assert_eq!(normalize_command_basename(r"..\bin\script.ps1"), "script");
    assert_eq!(normalize_command_basename("format.com"), "format");
    assert_eq!(normalize_command_basename(r"/usr/bin/g\it"), "git");
    assert_eq!(normalize_command_basename(r"'r\m'"), "rm");
    assert_eq!(normalize_command_basename("r^d"), "rd");
    assert_eq!(normalize_command_basename("d^el"), "del");
}

#[test]
fn wrapper_helpers_cover_all_wrappers_options_and_overflow() {
    assert!(wrapper_opt_takes_value("sudo", "--user"));
    assert!(wrapper_opt_takes_value("sudo", "--chdir"));
    assert!(wrapper_opt_takes_value("sudo", "-u"));
    assert!(wrapper_opt_takes_value("sudo", "-nu"));
    assert!(!wrapper_opt_takes_value("sudo", "-n"));
    assert!(!wrapper_opt_takes_value("sudo", "-uroot"));
    assert!(wrapper_opt_takes_value("env", "-u"));
    assert!(wrapper_opt_takes_value("env", "--unset"));
    assert!(wrapper_opt_takes_value("env", "-C"));
    assert!(wrapper_opt_takes_value("env", "--chdir"));
    assert!(!wrapper_opt_takes_value("env", "-i"));
    assert!(wrapper_opt_takes_value("nice", "-n"));
    assert!(wrapper_opt_takes_value("nice", "--adjustment"));
    assert!(wrapper_opt_takes_value("timeout", "-k"));
    assert!(wrapper_opt_takes_value("timeout", "--kill-after"));
    assert!(wrapper_opt_takes_value("timeout", "-s"));
    assert!(wrapper_opt_takes_value("timeout", "--signal"));
    assert!(wrapper_opt_takes_value("stdbuf", "-i"));
    assert!(wrapper_opt_takes_value("stdbuf", "-o"));
    assert!(wrapper_opt_takes_value("stdbuf", "-e"));
    assert!(wrapper_opt_takes_value("stdbuf", "--output"));
    assert!(wrapper_opt_takes_value("xargs", "-I"));
    assert!(wrapper_opt_takes_value("xargs", "-n"));
    assert!(wrapper_opt_takes_value("xargs", "-P"));
    assert!(wrapper_opt_takes_value("xargs", "--max-args"));
    assert!(!wrapper_opt_takes_value("xargs", "-0"));
    assert!(!wrapper_opt_takes_value("cat", "-n"));
    assert!(!wrapper_opt_takes_value("sudo", "foo"));

    assert!(is_timeout_duration_token("10"));
    assert!(is_timeout_duration_token("+5"));
    assert!(is_timeout_duration_token(".5"));
    assert!(!is_timeout_duration_token("-k"));

    // `!`、常规包装器、选项值与环境变量赋值剥离
    let (res, overflow) = strip_wrapper_prefixes(&vec_str(&[
        "!", "sudo", "-u", "root", "timeout", "-s", "KILL", "10", "nice", "-n", "5", "stdbuf",
        "-o", "L", "command", "--", "FOO=1", "rm", "-rf", ".",
    ]));
    assert!(!overflow);
    assert_eq!(res, vec_str(&["rm", "-rf", "."]));

    for w in ["builtin", "exec", "nohup", "time", "setsid", "xargs"] {
        let (stripped, ov) = strip_wrapper_prefixes(&vec_str(&[w, "ls"]));
        assert!(!ov);
        assert_eq!(stripped, vec_str(&["ls"]));
    }

    // `env -S`、`--split-string`、`--split-string=...` 与内联 `-S...`
    let (s1, ov1) = strip_wrapper_prefixes(&vec_str(&["env", "-S", "rm -rf a"]));
    assert!(!ov1);
    assert_eq!(s1, vec_str(&["rm", "-rf", "a"]));

    let (s2, ov2) = strip_wrapper_prefixes(&vec_str(&["env", "--split-string", "git status"]));
    assert!(!ov2);
    assert_eq!(s2, vec_str(&["git", "status"]));

    let (s3, ov3) = strip_wrapper_prefixes(&vec_str(&["env", "--split-string=echo hi"]));
    assert!(!ov3);
    assert_eq!(s3, vec_str(&["echo", "hi"]));

    let (s4, ov4) = strip_wrapper_prefixes(&vec_str(&["env", "-Srm", "-rf", "b"]));
    assert!(!ov4);
    assert_eq!(s4, vec_str(&["rm", "-rf", "b"]));

    // 嵌套 `env -S` 超过上限 4 次返回 overflow=true
    let (_, ov_limit) = strip_wrapper_prefixes(&vec_str(&[
        "env",
        "-S",
        "env -S \"env -S 'env -S \\\"env -S rm\\\"'\"",
    ]));
    assert!(ov_limit);

    // 单独 `-S` 缺少参数不 panic
    let (empty_s, ov_empty) = strip_wrapper_prefixes(&vec_str(&["env", "-S"]));
    assert!(!ov_empty);
    assert!(empty_s.is_empty());
}

#[test]
fn expand_windows_slash_switches_splits_combined_switches() {
    let expanded = expand_windows_slash_switches(&vec_str(&["/s/q", "/^f/^s/q", "/f", "path"]));
    assert_eq!(
        expanded,
        vec_str(&["/s", "/q", "/f", "/s", "/q", "/f", "path"])
    );
}

#[test]
fn extract_interpreter_payload_covers_posix_cmd_powershell_and_unknown() {
    for shell in ["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"] {
        assert_eq!(
            extract_interpreter_payload(shell, &vec_str(&["-c", "rm -rf ."])),
            Some("rm -rf .".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(shell, &vec_str(&["-lc", "echo ok"])),
            Some("echo ok".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(shell, &vec_str(&["-c", "--", "git status"])),
            Some("git status".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(shell, &vec_str(&["-c/bin/rm", "-rf", "."])),
            Some("/bin/rm -rf .".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(shell, &vec_str(&["script.sh"])),
            None
        );
    }

    assert_eq!(
        extract_interpreter_payload("cmd", &vec_str(&["/c", "rd", "/s/q", "a"])),
        Some("rd /s/q a".to_string())
    );
    assert_eq!(
        extract_interpreter_payload("cmd", &vec_str(&["/k", "echo", "hi"])),
        Some("echo hi".to_string())
    );
    assert_eq!(
        extract_interpreter_payload("cmd", &vec_str(&["/^c", "del", "/f/s", "*"])),
        Some("del /f/s *".to_string())
    );
    assert_eq!(
        extract_interpreter_payload("cmd", &vec_str(&["/crd", "/s/q", "."])),
        Some("rd /s/q .".to_string())
    );
    assert_eq!(extract_interpreter_payload("cmd", &vec_str(&["/c"])), None);
    assert_eq!(
        extract_interpreter_payload("cmd", &vec_str(&["echo", "hi"])),
        None
    );

    for ps in ["powershell", "pwsh"] {
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-c", "Remove-Item", "-r", "-fo", "."])),
            Some("Remove-Item -r -fo .".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-Command", "Get-Date"])),
            Some("Get-Date".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-cmd", "Get-Date"])),
            Some("Get-Date".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-cRemove-Item", "."])),
            Some("Remove-Item .".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(
                ps,
                &vec_str(&[
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-WindowStyle",
                    "Hidden",
                    "-WorkingDirectory",
                    ".",
                    "Get-ChildItem",
                ]),
            ),
            Some("Get-ChildItem".to_string())
        );
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-File", "script.ps1"])),
            None
        );
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-f", "script.ps1"])),
            None
        );
        assert_eq!(
            extract_interpreter_payload(ps, &vec_str(&["-NoProfile"])),
            None
        );
    }

    assert_eq!(
        extract_interpreter_payload("cat", &vec_str(&["-c", "foo"])),
        None
    );
}

#[test]
fn extract_inline_subshells_handles_quotes_escapes_nesting_and_unclosed() {
    assert_eq!(
        extract_inline_subshells(r#"echo $(rm -rf "a)b" 'c)d' \) e)"#),
        vec_str(&[r#"rm -rf "a)b" 'c)d' \) e"#])
    );
    // 嵌套与多余右括号同时返回 first_close 与 last_close 片段
    let extra = extract_inline_subshells("echo $(echo $(id)))");
    assert!(extra.iter().any(|s| s == "echo $(id)"));
    assert!(extra.iter().any(|s| s == "echo $(id))"));
    // 未闭合 $(...)
    assert_eq!(
        extract_inline_subshells("echo $(rm -rf /"),
        vec_str(&["rm -rf /"])
    );
    // 反引号（含引号与转义）与未闭合反引号
    assert_eq!(
        extract_inline_subshells(r#"echo `rm -rf "a\`b" 'c`d'`"#),
        vec_str(&[r#"rm -rf "a\`b" 'c`d'"#])
    );
    assert_eq!(
        extract_inline_subshells("echo `git clean -fd"),
        vec_str(&["git clean -fd"])
    );
}

#[test]
fn inspect_git_segment_covers_flags_and_subcommands() {
    assert_eq!(
        inspect_git_segment(&vec_str(&[
            "-c",
            "a=b",
            "--git-dir",
            ".git",
            "--work-tree",
            ".",
            "--namespace",
            "ns",
            "--exec-path",
            "/usr/lib/git",
            "--super-prefix",
            "p/",
            "--config-env",
            "k=ENV",
            "--no-pager",
            "--bare",
            "reset",
            "--hard",
        ])),
        Some("SHELL_GIT_RESET_HARD")
    );
    assert_eq!(
        inspect_git_segment(&vec_str(&["clean", "-fd"])),
        Some("SHELL_GIT_CLEAN_FDX")
    );
    assert_eq!(
        inspect_git_segment(&vec_str(&["clean", "--force", "-x"])),
        Some("SHELL_GIT_CLEAN_FDX")
    );
    assert_eq!(inspect_git_segment(&vec_str(&["clean", "-n"])), None);
    assert_eq!(
        inspect_git_segment(&vec_str(&["push", "-f"])),
        Some("SHELL_GIT_FORCE_PUSH")
    );
    assert_eq!(
        inspect_git_segment(&vec_str(&["push", "--force"])),
        Some("SHELL_GIT_FORCE_PUSH")
    );
    assert_eq!(
        inspect_git_segment(&vec_str(&["push", "--force-with-lease"])),
        Some("SHELL_GIT_FORCE_PUSH")
    );
    assert_eq!(
        inspect_git_segment(&vec_str(&["push", "origin", "main"])),
        None
    );
    assert_eq!(inspect_git_segment(&vec_str(&["--no-pager"])), None);
}

#[test]
fn inspect_find_segment_covers_delete_exec_variants_and_overflow() {
    assert_eq!(
        inspect_find_segment(&vec_str(&[".", "-delete"]), 0),
        Some("SHELL_FIND_DELETE")
    );
    for exec_flag in ["-exec", "-execdir", "-ok", "-okdir"] {
        assert_eq!(
            inspect_find_segment(&vec_str(&[".", exec_flag, "rm", "-rf", "{}", ";"]), 0),
            Some("SHELL_RM_RF")
        );
    }
    for del_cmd in [
        "unlink",
        "rmdir",
        "rd",
        "del",
        "erase",
        "shred",
        "truncate",
        "remove-item",
        "ri",
    ] {
        assert_eq!(
            inspect_find_segment(&vec_str(&[".", "-exec", del_cmd, "{}", "+"]), 0),
            Some("SHELL_FIND_EXEC_DELETE"),
            "del_cmd={del_cmd}"
        );
    }
    assert_eq!(
        inspect_find_segment(&vec_str(&[".", "-exec", "rm", "{}", r"\;"]), 0),
        Some("SHELL_FIND_EXEC_DELETE")
    );
    assert_eq!(
        inspect_find_segment(
            &vec_str(&[
                ".",
                "-exec",
                "env",
                "-S",
                "env -S \"env -S 'env -S \\\"env -S rm\\\"'\"",
                ";",
            ]),
            0,
        ),
        Some("SHELL_WRAPPER_EXPANSION_LIMIT")
    );
    assert_eq!(
        inspect_find_segment(&vec_str(&[".", "-exec", "sh", "-c", "rm -rf /", ";"]), 0,),
        Some("SHELL_RM_RF")
    );
    assert_eq!(
        inspect_find_segment(&vec_str(&[".", "-exec", "echo", "{}", "+"]), 0),
        None
    );
}

#[test]
fn inspect_shell_segment_and_oneliners_cover_all_rule_branches() {
    assert!(is_destructive_script_oneliner("shutil.rmtree('x')"));
    assert!(is_destructive_script_oneliner("fs.rmsync('x')"));
    assert!(is_destructive_script_oneliner(
        "child_process.execsync('x')"
    ));
    assert!(is_destructive_script_oneliner("unlink('x')"));
    assert!(is_destructive_script_oneliner("fileutils.rm('x')"));
    assert!(is_destructive_script_oneliner(
        "open('foo.txt', 'w').write('x')"
    ));
    assert!(is_destructive_script_oneliner("open('foo.txt', mode='a')"));
    assert!(!is_destructive_script_oneliner(
        "open('foo.txt', 'r').read()"
    ));

    // 管道接收端
    for sh in ["sh", "dash", "ash"] {
        assert_eq!(
            inspect_shell_segment(true, &vec_str(&[sh])),
            Some("SHELL_PIPE_TO_SH")
        );
    }
    for sh in ["bash", "zsh", "fish"] {
        assert_eq!(
            inspect_shell_segment(true, &vec_str(&[sh])),
            Some("SHELL_PIPE_TO_BASH")
        );
    }
    for sh in ["iex", "invoke-expression", "powershell", "pwsh", "cmd"] {
        assert_eq!(
            inspect_shell_segment(true, &vec_str(&[sh])),
            Some("SHELL_PIPE_TO_IEX")
        );
    }
    assert_eq!(inspect_shell_segment(true, &vec_str(&["grep", "a"])), None);

    // 包装器溢出
    assert_eq!(
        inspect_shell_segment(
            false,
            &vec_str(&["env", "-S", "env -S \"env -S 'env -S \\\"env -S rm\\\"'\"",]),
        ),
        Some("SHELL_WRAPPER_EXPANSION_LIMIT")
    );

    // rm / remove-item / del / erase / rd / rmdir
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["rm", "--recursive", "--force", "dir"])),
        Some("SHELL_RM_RF")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["rm", "-r", "dir"])),
        None
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["ri", "-r", "-fo", "dir"])),
        Some("SHELL_REMOVE_ITEM_FORCE")
    );
    assert_eq!(
        inspect_shell_segment(
            false,
            &vec_str(&["Remove-Item", "-Recurse", "-Force", "dir"])
        ),
        Some("SHELL_REMOVE_ITEM_FORCE")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["Remove-Item", "-Recurse", "dir"])),
        None
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["del", "/f/s", "*"])),
        Some("SHELL_DEL_FORCE")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["erase", "/f", "/s", "*"])),
        Some("SHELL_DEL_FORCE")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["rd", "/s/q", "dir"])),
        Some("SHELL_RD_FORCE")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["rmdir", "/s", "/q", "dir"])),
        Some("SHELL_RD_FORCE")
    );

    // PowerShell 编码参数
    for flag in ["-e", "-ec", "-en", "-enc", "-EncodedCommand"] {
        assert_eq!(
            inspect_shell_segment(false, &vec_str(&["powershell", flag, "AAA="])),
            Some("SHELL_ENCODED_POWERSHELL")
        );
    }

    // 脚本语言破坏性单行与 heredoc/stdin
    for interp in [
        "python", "python3", "py", "node", "deno", "bun", "perl", "ruby",
    ] {
        assert_eq!(
            inspect_shell_segment(false, &vec_str(&[interp, "-c", "shutil.rmtree('x')"])),
            Some("SHELL_SCRIPT_DESTRUCTIVE_ONELINER")
        );
        assert_eq!(
            inspect_shell_segment(false, &vec_str(&[interp, "-"])),
            Some("SHELL_SCRIPT_HEREDOC_EXEC")
        );
    }
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["python3", "<<EOF"])),
        Some("SHELL_SCRIPT_HEREDOC_EXEC")
    );

    // 动态执行与高危系统操作
    for dyn_cmd in ["iex", "invoke-expression", "eval"] {
        assert_eq!(
            inspect_shell_segment(false, &vec_str(&[dyn_cmd, "$x"])),
            Some("SHELL_DYNAMIC_EVAL")
        );
    }
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["mkfs", "/dev/sda1"])),
        Some("SHELL_CRITICAL_SYSTEM_OP")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["diskpart"])),
        Some("SHELL_CRITICAL_SYSTEM_OP")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["dd", "if=/dev/zero", "of=/dev/sda"])),
        Some("SHELL_CRITICAL_SYSTEM_OP")
    );
    assert_eq!(
        inspect_shell_segment(false, &vec_str(&["dd", "if=a", "of=out.bin"])),
        None
    );
}

#[test]
fn depth_limits_and_sed_in_place_detection_cover_all_paths() {
    assert_eq!(detect_destructive_shell_pattern("   "), None);
    assert_eq!(
        detect_destructive_shell_pattern_depth("echo ok", 7),
        Some("SHELL_NESTING_DEPTH_EXCEEDED")
    );
    assert_eq!(
        detect_destructive_shell_pattern(
            "env -S \"env -S 'env -S \\\"env -S \\\\\\\"env -S rm\\\\\\\"\\\"'\"",
        ),
        Some("SHELL_WRAPPER_EXPANSION_LIMIT")
    );

    assert!(!has_sed_in_place_signal_structured("   "));
    assert!(has_sed_in_place_signal_depth("echo ok", 7));
    assert!(has_sed_in_place_signal_structured(
        "env -S \"env -S 'env -S \\\"env -S \\\\\\\"env -S sed\\\\\\\"\\\"'\"",
    ));
    assert!(has_sed_in_place_signal_structured("sed -i 's/a/b/' file"));
    assert!(has_sed_in_place_signal_structured(
        "sed -ibak 's/a/b/' file"
    ));
    assert!(has_sed_in_place_signal_structured(
        "sed --in-place 's/a/b/' file"
    ));
    assert!(has_sed_in_place_signal_structured(
        "sed --in-place=.bak 's/a/b/' file"
    ));
    assert!(has_sed_in_place_signal_structured("sed -ni 's/a/b/' file"));
    assert!(!has_sed_in_place_signal_structured(
        "sed -e 's/i/j/' -f rules.sed -- -i file"
    ));
    assert!(has_sed_in_place_signal_structured(
        "bash -c \"sed --in-place 's/a/b/' file\""
    ));
    assert!(has_sed_in_place_signal_structured(
        "echo $(sed -i 's/a/b/' file)"
    ));
    assert!(!has_sed_in_place_signal_structured(
        "sed -n '1p' file | grep -i x"
    ));
}

#[test]
fn w3c4_shell_lex_remaining_branch_coverage() {
    // Wrapper boolean flag (wrapper_opt_takes_value == false => idx += 1)
    let (stripped, overflow) =
        strip_wrapper_prefixes(&vec_str(&["sudo", "-n", "env", "-i", "echo", "hi"]));
    assert!(!overflow);
    assert_eq!(stripped, vec_str(&["echo", "hi"]));

    // Interpreter payload edge cases
    assert_eq!(
        extract_interpreter_payload("sh", &vec_str(&["-lcfoo", "bar"])),
        Some("bar".to_string())
    );
    assert_eq!(extract_interpreter_payload("sh", &vec_str(&["-c"])), None);
    assert_eq!(
        extract_interpreter_payload("cmd", &vec_str(&["/x", "echo"])),
        None
    );
    assert_eq!(
        extract_interpreter_payload("powershell", &vec_str(&["-Command"])),
        None
    );

    // Empty and trailing unclosed subshells / backticks
    assert!(extract_inline_subshells("echo $()").is_empty());
    assert!(extract_inline_subshells("echo $(").is_empty());
    assert!(extract_inline_subshells("echo ``").is_empty());
    assert!(extract_inline_subshells("echo `").is_empty());

    // find -exec with empty token list and benign interpreter payload
    assert_eq!(
        inspect_find_segment(
            &vec_str(&[".", "-exec", ";", "-exec", "sh", "-c", "echo ok", ";"]),
            0
        ),
        None
    );

    // Empty stripped segment & benign find/interpreter/subshell paths
    assert_eq!(inspect_shell_segment(false, &[]), None);
    assert_eq!(inspect_shell_segment(false, &vec_str(&["env"])), None);
    assert_eq!(inspect_shell_segment(false, &vec_str(&["find", "."])), None);
    assert_eq!(detect_destructive_shell_pattern("env"), None);
    assert_eq!(
        detect_destructive_shell_pattern("sh -c \"echo safe\""),
        None
    );
    assert_eq!(
        detect_destructive_shell_pattern("echo \"$(echo safe)\""),
        None
    );

    // has_sed_in_place_signal_structured with empty wrapper, benign interpreter, and quoted $(...)
    assert!(!has_sed_in_place_signal_structured("env"));
    assert!(!has_sed_in_place_signal_structured("bash -c \"echo safe\""));
    assert!(!has_sed_in_place_signal_structured("echo \"$(echo safe)\""));
    assert!(has_sed_in_place_signal_structured(
        "echo \"$(sed -i 's/a/b/' file)\""
    ));
}

#[test]
fn w3c7_shell_lex_wrapper_expansion_and_interpreter_edge_cases() {
    // `env --split-string=` and `-S<inline>` expansion paths plus `timeout` duration token.
    let (stripped, overflow) = strip_wrapper_prefixes(&vec_str(&[
        "FOO=bar",
        "env",
        "--split-string=timeout 5s echo hi",
    ]));
    assert!(!overflow);
    assert_eq!(stripped, vec_str(&["echo", "hi"]));

    let (stripped_s, overflow_s) = strip_wrapper_prefixes(&vec_str(&["env", "-S-i echo ok"]));
    assert!(!overflow_s);
    assert_eq!(stripped_s, vec_str(&["-i", "echo", "ok"]));

    // 5 chained `-S` expansions trigger SHELL_WRAPPER_EXPANSION_LIMIT (limit is 4).
    let (_, overflow_lim) = strip_wrapper_prefixes(&vec_str(&[
        "env", "-S", "env", "-S", "env", "-S", "env", "-S", "env", "-S", "ls",
    ]));
    assert!(overflow_lim);

    // `sh -c -- <payload>` skips `--` separators; `powershell -ExecutionPolicy Bypass -Command` skips value flag.
    assert_eq!(
        extract_interpreter_payload("sh", &vec_str(&["-c", "--", "rm -rf /"])),
        Some("rm -rf /".to_string())
    );
    assert_eq!(
        extract_interpreter_payload(
            "powershell",
            &vec_str(&["-ExecutionPolicy", "Bypass", "echo hi"])
        ),
        Some("echo hi".to_string())
    );
    assert_eq!(
        detect_destructive_shell_pattern("env -S env -S env -S env -S env -S true"),
        Some("SHELL_WRAPPER_EXPANSION_LIMIT")
    );
}
