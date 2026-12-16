#!/bin/sh
# Claude Code PreToolUse hook for Bash (see .claude/settings.json).
# Only `git commit` and `git push` are gated; every other tool call passes immediately, even if
# something in this hook is broken (local-review-gate: never block non-target operations).
# Host tools only: git, awk, sed and POSIX sh. No jq/node.
#
# Every simple command of the tool call is inspected (DR-0005): the command string is decoded from
# the JSON input, split on unquoted separators, and quoted text and here-document bodies are never
# treated as commands. `sh -c '...'`, `eval ...` and wrappers such as `env` are inspected
# recursively. What cannot be inspected (command substitution, `$` expansions in a command name or
# in git commit / git push arguments, xargs feeding git, a shell reading a script from stdin or a
# file, other interpreters such as python or awk) is refused when the call mentions git and
# commit or push. Known limits (the git pre-commit / pre-push hooks and the permission deny rules
# remain as the other layers): aliases already in the git config are not resolved, script files
# are not read, and text that spells "git commit" only after expansion is not recognized.

input=$(cat 2>/dev/null) || exit 0
[ -n "$input" ] || exit 0

TAB=$(printf '\t')

# The analyzer prints one line per result: "block<TAB>message" or "target<TAB>commit|push".
# shellcheck disable=SC2016 # the awk program is single-quoted on purpose
ANALYZE='
function emit_block(msg) { if (!blocked) print "block\t" msg; blocked = 1 }

function hexval(h,   i, c, v) {
  v = 0
  h = tolower(h)
  if (length(h) != 4) return -1
  for (i = 1; i <= 4; i++) {
    c = index("0123456789abcdef", substr(h, i, 1))
    if (c == 0) return -1
    v = v * 16 + c - 1
  }
  return v
}

# Returns the string value of the first key named k of a JSON object, or "\001none". With top
# set, only a key of the outermost object counts.
function json_string(s, k, top,   n, i, c, e, str, code, ntok, kind, val, lvl, level) {
  n = length(s); i = 1; ntok = 0; lvl = 0
  while (i <= n) {
    c = substr(s, i, 1)
    if (c == "\"") {
      str = ""
      i++
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "\"") break
        if (c == "\\") {
          i++
          e = substr(s, i, 1)
          if (e == "n") str = str "\n"
          else if (e == "t") str = str "\t"
          else if (e == "r") str = str "\r"
          else if (e == "b" || e == "f") str = str " "
          else if (e == "u") {
            code = hexval(substr(s, i + 1, 4))
            i += 4
            if (code == 10) str = str "\n"
            else if (code == 9) str = str "\t"
            else if (code >= 32 && code < 127) str = str sprintf("%c", code)
            else str = str "?"
          } else str = str e
        } else str = str c
        i++
      }
      if (i > n) return "\001none"
      ntok++; kind[ntok] = "s"; val[ntok] = str; level[ntok] = lvl
      i++
      continue
    }
    if (c == "{" || c == "}" || c == "[" || c == "]" || c == "," || c == ":") {
      if (c == "{" || c == "[") lvl++
      if (c == "}" || c == "]") lvl--
      ntok++; kind[ntok] = c
    }
    i++
  }
  for (i = 2; i + 2 <= ntok; i++)
    if (kind[i] == "s" && val[i] == k && (kind[i - 1] == "{" || kind[i - 1] == ",") &&
        kind[i + 1] == ":" && kind[i + 2] == "s" && (!top || level[i] == 1)) return val[i + 2]
  return "\001none"
}

# --- where a command runs -----------------------------------------------------------------------
# The hook process need not run where Claude runs the command (a worktree, a cd earlier in the
# session, a cd or git -C in this call). Each git commit / git push is checked in every directory
# it may run in: a set of paths joined by \034, starting from the "cwd" of the input. A directory
# this hook cannot know (cd -, cd ~, cd to a computed path) is UNK, which blocks a target. A cd to
# an existing directory is taken to succeed (the shell side blocks a target in a missing one).
function set_add(set, d,   m, i, p) {
  if (set == "") return d
  m = split(set, p, "\034")
  for (i = 1; i <= m; i++) if (p[i] == d) return set
  return set "\034" d
}

function set_union(a, b,   m, i, p) {
  m = split(b, p, "\034")
  for (i = 1; i <= m; i++) a = set_add(a, p[i])
  return a
}

function resolve(dir, p) {
  if (dir == UNK || p ~ /^~/ || index(p, "\n") > 0 || p == "") return UNK
  if (substr(p, 1, 1) == "/") return p
  return dir "/" p
}

function resolve_all(set, p,   m, i, q, out) {
  out = ""
  m = split(set, q, "\034")
  for (i = 1; i <= m; i++) out = set_add(out, resolve(q[i], p))
  return out
}

function add_targets(sc, set,   m, i, q, key) {
  m = split(set, q, "\034")
  for (i = 1; i <= m; i++) {
    key = sc SUBSEP q[i]
    if (key in target_seen) continue
    target_seen[key] = 1
    target_list[++ntargets] = sc "\t" q[i]
  }
}

function block_location(sc) {
  emit_block("review-gate: --git-dir, --work-tree or GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / GIT_COMMON_DIR on git " sc " point git at another repository or index than the work tree this hook checks. Run git " sc " in its work tree (cd <path> && git " sc ", or git -C <path> " sc ").")
}

# a cd, pushd or popd at a[k..n]: applies it to cur according to the separators around it.
function change_dir(a, d, n, k,   name, j, target, newset) {
  name = base(a[k])
  target = ""
  newset = ""
  for (j = k + 1; j <= n; j++) {
    if (d[j]) { newset = UNK; break }
    if (a[j] == "--") continue
    if (target == "" && a[j] ~ /^-[LPe@]+$/) continue
    if (target != "") { newset = UNK; break }
    target = a[j]
  }
  if (newset == "") {
    if (name == "popd" || target == "" || target == "-" || target ~ /^[+-][0-9]+$/) newset = UNK
    else newset = resolve_all(cur, target)
  }
  # A cd in a pipeline or in the background runs in a subshell: no effect on what follows.
  if (prev_sep == "|" || next_sep == "|" || next_sep == "&") return
  # A cd that may be skipped leaves the old directories possible as well.
  if (control || prev_sep == "||") cur = set_union(cur, newset)
  else cur = newset
}

# Called at each separator after the command before it was inspected.
function end_list() {
  # After && or || anywhere in the list, a command after the list may run with or without a cd
  # that the list made.
  if (list_andor) cur = set_union(cur, list_start)
  list_start = cur
  list_andor = 0
}

function apply_sep(sep) {
  if (sep == "&&") list_andor = 1
  else if (sep == "||") { list_andor = 1; cur = set_union(cur, list_start) }
  else if (sep == "(") {
    sp++
    stk_cur[sp] = cur; stk_ls[sp] = list_start; stk_ao[sp] = list_andor
    list_start = cur; list_andor = 0
  } else if (sep == ")") {
    end_list()
    if (sp > 0) {
      cur = stk_cur[sp]; list_start = stk_ls[sp]; list_andor = stk_ao[sp]
      sp--
    } else control = 1
  } else if (sep != "|") end_list()
  prev_sep = (sep == "(") ? "start" : sep
}

function base(w) { sub(/.*\//, "", w); return w }

# A git config key given on the command line (-c, --config-env, git config).
function check_config_key(v) {
  v = tolower(v)
  if (v ~ /^core\.hookspath/)
    emit_block("review-gate: overriding core.hooksPath disables the git hooks and is forbidden (AGENTS.md).")
  if (v ~ /^alias\./)
    emit_block("review-gate: defining a git alias on the command line hides the subcommand from this hook. Run git commit / git push directly.")
}

function block_expansion(sc) {
  emit_block("review-gate: a $ expansion in the arguments of git " sc " could hide --no-verify or -n from this hook. Write the values literally (a quoted -m message is fine).")
}

# a: words, d: 1 when the word contains a $ expansion, n: word count, k: first argument.
function inspect_commit(a, d, n, k,   w, j, ch) {
  for (; k <= n; k++) {
    w = a[k]
    if (w == "--") break
    if (d[k]) { block_expansion("commit"); continue }
    if (w ~ /^--no-veri/) {
      # git accepts unique prefixes of long options (gitcli(7)), so --no-veri is --no-verify.
      emit_block("review-gate: --no-verify bypasses the review gate and is forbidden (AGENTS.md).")
    } else if (w ~ /^--/) {
      if (w !~ /=/ && (w in commit_value_options)) k++
    } else if (w ~ /^-./) {
      for (j = 2; j <= length(w); j++) {
        ch = substr(w, j, 1)
        if (ch == "n") {
          emit_block("review-gate: \047git commit -n\047 bypasses the review gate and is forbidden (AGENTS.md).")
          break
        }
        # The rest of the word, or the next word, is the value of these options.
        if (index("mFCct", ch) > 0) { if (j == length(w)) k++; break }
        # Optional values attached to the option.
        if (ch == "S" || ch == "u") break
      }
    }
  }
}

function inspect_push(a, d, n, k,   w) {
  for (; k <= n; k++) {
    w = a[k]
    if (d[k]) { block_expansion("push"); continue }
    if (w ~ /^--no-veri/)
      emit_block("review-gate: --no-verify bypasses the review gate and is forbidden (AGENTS.md).")
  }
}

function inspect_config(a, d, n, k,   j, reading) {
  reading = 0
  for (j = k; j <= n; j++)
    if (a[j] ~ /^(--get|--get-all|--get-regexp|-l|--list|get|list)$/) reading = 1
  if (reading) return
  for (j = k; j <= n; j++) {
    if (d[j]) { dynamic = 1; continue }
    if (tolower(a[j]) ~ /^core\.hookspath/)
      emit_block("review-gate: setting core.hooksPath disables the git hooks and is forbidden (AGENTS.md).")
  }
}

function inspect_git(a, d, n, k, envcfg, envloc,   w, sc, gdir, gloc) {
  gdir = cur
  gloc = envloc
  for (k++; k <= n; k++) {
    w = a[k]
    if (d[k]) { dynamic = 1; continue }
    if (w == "-c" || w == "--config-env") {
      if (d[k + 1]) dynamic = 1
      check_config_key(a[k + 1])
      k++
      continue
    }
    if (w ~ /^-c./) { check_config_key(substr(w, 3)); continue }
    if (w ~ /^--config-env=/) { check_config_key(substr(w, 14)); continue }
    # git -C changes the directory git runs in; several apply in order (git(1)).
    if (w == "-C") {
      gdir = d[k + 1] ? UNK : resolve_all(gdir, a[k + 1])
      k++
      continue
    }
    if (w == "--git-dir" || w == "--work-tree") { gloc = 1; k++; continue }
    if (w ~ /^--(git-dir|work-tree)=/) { gloc = 1; continue }
    if (w == "--namespace" || w == "--super-prefix") {
      k++
      continue
    }
    if (w ~ /^-/) continue
    break
  }
  if (k > n) return
  sc = a[k]
  if (sc == "config") { inspect_config(a, d, n, k + 1); return }
  if (sc != "commit" && sc != "push") return
  if (envcfg)
    emit_block("review-gate: GIT_CONFIG_* environment overrides on git " sc " can disable the git hooks and are forbidden (AGENTS.md).")
  if (gloc) block_location(sc)
  add_targets(sc, gdir)
  if (sc == "commit") inspect_commit(a, d, n, k + 1)
  else inspect_push(a, d, n, k + 1)
}

# Inspects the words a[k..n] as a simple command of their own (the command a wrapper runs).
function inspect_from(a, d, n, k, depth,   m, sa, sd) {
  if (depth > 4) { unsafe = 1; return }
  split("", sa); split("", sd)
  for (m = 0; k <= n; k++) { m++; sa[m] = a[k]; sd[m] = d[k] }
  inspect(sa, sd, m, depth + 1)
}

function inspect(a, d, n, depth,   k, name, envcfg, envloc, j, rest, saved) {
  k = 1; envcfg = 0; envloc = 0
  while (k <= n) {
    while (k <= n && a[k] ~ /^[A-Za-z_][A-Za-z0-9_]*=/) {
      if (a[k] ~ /^GIT_CONFIG/) envcfg = 1
      if (a[k] ~ gitloc_vars) envloc = 1
      k++
    }
    if (k > n) {
      # A bare assignment can be exported later in the same shell.
      if (envcfg)
        emit_block("review-gate: setting GIT_CONFIG_* variables can disable the git hooks and is forbidden (AGENTS.md).")
      if (envloc) gitenv = 1
      return
    }
    if (d[k]) { dynamic = 1; return }
    name = base(a[k])
    # Reserved words and grouping that precede a command. Inside a compound command a cd may or
    # may not run, so from here on a cd only adds directories (change_dir).
    if (name ~ /^(!|\{|\}|then|do|else|elif|if|while|until|time)$/) {
      if (name != "!" && name != "time") control = 1
      k++
      continue
    }
    if (name ~ /^(case|for|select|function)$/) { control = 1; return }
    if (name ~ /^(cd|pushd|popd|chdir)$/) { change_dir(a, d, n, k); return }
    if (name == "git") { inspect_git(a, d, n, k, envcfg, envloc); return }
    if (name ~ /^(export|declare|typeset|readonly|local|setenv)$/) {
      for (j = k + 1; j <= n; j++) {
        if (a[j] ~ /^GIT_CONFIG/)
          emit_block("review-gate: setting GIT_CONFIG_* variables can disable the git hooks and is forbidden (AGENTS.md).")
        if (a[j] ~ gitloc_vars) gitenv = 1
      }
      return
    }
    # Code this hook cannot read: a shell reading a script from stdin or a file, sourcing, or
    # another interpreter. The call is refused if it mentions git and commit/push (in END), and
    # here-document bodies are inspected as commands.
    if (name == "source" || name == ".") { stdin_shell = 1; unsafe = 1; return }
    if (name ~ /^(python[0-9.]*|perl|ruby|node|nodejs|deno|bun|php|lua|tclsh|expect|osascript|awk|gawk|mawk|nawk|make|gmake|find|parallel|script)$/) {
      unsafe = 1
      return
    }
    # A trap, sh -c and env -S run their code later or in a child: a cd there does not move what
    # follows. eval runs in this shell, so its cd does.
    if (name == "trap") {
      saved = cur
      for (j = k + 1; j <= n; j++) { analyze(a[j], depth + 1); cur = saved }
      return
    }
    if (name == "eval") {
      rest = ""
      for (j = k + 1; j <= n; j++) rest = rest " " a[j]
      analyze(rest, depth + 1)
      return
    }
    if (name ~ /^(sh|bash|zsh|dash|ksh|ash)$/) {
      for (j = k + 1; j <= n; j++) {
        if (a[j] == "-o" || a[j] == "+o" || a[j] == "-O" || a[j] == "+O") { j++; continue }
        if (a[j] ~ /^-[A-Za-z]*c[A-Za-z]*$/) {
          if (d[j + 1]) dynamic = 1
          saved = cur
          analyze(a[j + 1], depth + 1)
          cur = saved
          return
        }
        if (a[j] !~ /^[-+]/) break
      }
      stdin_shell = 1
      unsafe = 1
      return
    }
    # Commands that run another command: the wrapped command is inspected like a command of its
    # own, starting at the first word that names a command this hook looks at. Option values of
    # the wrapper (timeout 10, nice -n 5) are skipped that way without knowing each wrapper.
    if (name ~ /^(env|command|exec|nohup|nice|timeout|gtimeout|xargs|sudo|doas|stdbuf|ionice|caffeinate|chronic|watch|builtin|unbuffer|setsid|flock|time)$/) {
      if (name == "env") {
        for (j = k + 1; j <= n; j++) if (a[j] == "-S" || a[j] ~ /^--split-string/) {
          saved = cur
          analyze(a[j + 1], depth + 1)
          cur = saved
          return
        }
      }
      # command and builtin run a builtin cd in this shell, so it moves what follows. The other
      # wrappers run their command in a child, where a cd has no effect on this shell.
      if (name == "command" || name == "builtin") {
        # Only command -p still runs the command; command -v / -V only describe it.
        for (j = k + 1; j <= n && !d[j] && a[j] == "-p"; j++) continue
        if (j <= n && !d[j] && a[j] ~ /^(cd|pushd|popd|chdir)$/) { change_dir(a, d, n, j); return }
      }
      # xargs appends arguments this hook cannot see.
      if (name == "xargs") dynamic = 1
      for (j = k + 1; j <= n; j++) {
        if (d[j]) { dynamic = 1; continue }
        if (a[j] ~ /^GIT_CONFIG[A-Za-z0-9_]*=/) {
          emit_block("review-gate: setting GIT_CONFIG_* variables can disable the git hooks and is forbidden (AGENTS.md).")
          continue
        }
        if (a[j] ~ gitloc_vars) { gitenv = 1; continue }
        if (base(a[j]) ~ commands_of_interest) {
          inspect_from(a, d, n, j, depth)
          return
        }
      }
      return
    }
    return
  }
}

# Splits s into simple commands, honoring quotes, escapes and here-documents, and inspects each.
function analyze(s, depth,   e_ls, e_ao, e_prev, e_sp) {
  if (depth > 4) { unsafe = 1; return }
  # The code starts a list of its own; the caller decides whether its cd outlives it.
  e_ls = list_start; e_ao = list_andor; e_prev = prev_sep; e_sp = sp
  list_start = cur; list_andor = 0; prev_sep = "start"
  analyze_words(s, depth)
  # An unclosed ( is a syntax error; stop trusting cd rather than guess.
  if (sp != e_sp) { control = 1; sp = e_sp }
  list_start = e_ls; list_andor = e_ao; prev_sep = e_prev
}

function analyze_words(s, depth,   n, i, j, c, c2, w, wd, inword, nw, words, dyn, skipnext, hd_next, hd_pending, hd_delim, line, sep) {
  n = length(s); i = 1; w = ""; wd = 0; inword = 0; nw = 0; skipnext = 0
  hd_next = 0; hd_pending = 0; hd_delim = ""
  split("", words); split("", dyn)
  while (i <= n + 1) {
    c = (i <= n) ? substr(s, i, 1) : "\n"
    if (i <= n && c == "\\") {
      c2 = substr(s, i + 1, 1)
      if (c2 != "\n") { w = w c2; inword = 1 }
      i += 2
      continue
    }
    if (i <= n && c == "\047") {
      j = index(substr(s, i + 1), "\047")
      if (j == 0) { unsafe = 1; w = w substr(s, i + 1); inword = 1; i = n + 1; continue }
      w = w substr(s, i + 1, j - 1); inword = 1
      i += j + 1
      continue
    }
    if (i <= n && c == "\"") {
      i++
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "\"") break
        if (c == "\\" && i < n) {
          c2 = substr(s, i + 1, 1)
          if (c2 == "\\" || c2 == "\"" || c2 == "$" || c2 == "`") { w = w c2; i += 2; continue }
          if (c2 == "\n") { i += 2; continue }
        }
        if (c == "`" || (c == "$" && substr(s, i + 1, 1) == "(")) unsafe = 1
        if (c == "$" || c == "`") wd = 1
        w = w c
        i++
      }
      if (i > n) unsafe = 1
      inword = 1
      i++
      continue
    }
    if (c == "`" || (c == "$" && substr(s, i + 1, 1) == "(")) unsafe = 1
    if ((c == "<" || c == ">") && substr(s, i + 1, 1) == "(") unsafe = 1
    if (c == "#" && !inword) {
      while (i <= n && substr(s, i, 1) != "\n") i++
      continue
    }
    if (c == " " || c == "\t" || c == "<" || c == ">" || c == ";" || c == "&" || c == "|" || c == "\n" || c == "(" || c == ")") {
      if (c == "<" || c == ">") {
        # A number right before a redirection is a file descriptor, not a word.
        if (inword && w ~ /^[0-9]+$/) { w = ""; inword = 0 }
      }
      if (inword) {
        if (skipnext) {
          skipnext = 0
          if (hd_next) { hd_delim = w; hd_pending = 1; hd_next = 0 }
        } else {
          words[++nw] = w
          dyn[nw] = wd
        }
      }
      w = ""; wd = 0; inword = 0
      if (c == "<" || c == ">") {
        # In bash arithmetic, (( x << 2 )) is a shift, not a here-document.
        if (c == "<" && substr(s, i + 1, 1) == "<" && substr(s, i + 2, 1) != "<" && index(s, "((") == 0) {
          hd_next = 1
          i++
          if (substr(s, i + 1, 1) == "-") i++
        }
        while (i + 1 <= n && substr(s, i + 1, 1) ~ /[<>&|]/) i++
        skipnext = 1
      } else if (c == "&" && substr(s, i + 1, 1) == ">") {
        # &> and &>> redirect the output; they do not end the command.
        while (i + 1 <= n && substr(s, i + 1, 1) ~ /[<>&|]/) i++
        skipnext = 1
      } else if (c != " " && c != "\t") {
        sep = c
        if ((c == "&" || c == "|") && substr(s, i + 1, 1) == c) { sep = c c; i++ }
        next_sep = sep
        if (nw > 0) inspect(words, dyn, nw, depth)
        split("", words); split("", dyn); nw = 0; skipnext = 0
        if (c == "\n" && hd_pending) {
          # The here-document body is not a command line of this call. It is kept and inspected
          # in END only if the call also runs a shell that may read it from stdin.
          hd_pending = 0
          nbodies++
          bodies[nbodies] = ""
          body_depth[nbodies] = depth
          while (i < n) {
            j = index(substr(s, i + 1), "\n")
            line = (j == 0) ? substr(s, i + 1) : substr(s, i + 1, j - 1)
            i = (j == 0) ? n : i + j
            sub(/^\t+/, "", line)
            if (line == hd_delim) break
            bodies[nbodies] = bodies[nbodies] line "\n"
          }
          body_cur[nbodies] = cur
        }
        apply_sep(sep)
      }
      i++
      continue
    }
    if (c == "$") wd = 1
    w = w c; inword = 1
    i++
  }
}

BEGIN {
  split("--message --file --author --date --template --reuse-message --reedit-message --fixup --squash --cleanup --trailer --pathspec-from-file", tmp, " ")
  for (t in tmp) commit_value_options[tmp[t]] = 1
  # Command names that inspect() handles; a wrapper hands its command over at the first of them.
  commands_of_interest = "^(git|eval|trap|source|\\.|export|declare|typeset|readonly|local|setenv|sh|bash|zsh|dash|ksh|ash|python[0-9.]*|perl|ruby|node|nodejs|deno|bun|php|lua|tclsh|expect|osascript|awk|gawk|mawk|nawk|make|gmake|find|parallel|script|env|command|exec|nohup|nice|timeout|gtimeout|xargs|sudo|doas|stdbuf|ionice|caffeinate|chronic|watch|builtin|unbuffer|setsid|flock)$"
  # Variables that make git use another repository, work tree or index than that of its directory.
  gitloc_vars = "^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR)="
  UNK = "\001?"
}
{ buf = buf (NR > 1 ? "\n" : "") $0 }
END {
  cmd = json_string(buf, "command", 0)
  if (cmd == "\001none") exit 0
  # Claude Code puts the directory Claude works in into "cwd" (it follows cd and worktrees). The
  # hook process may run elsewhere. Without it, the directory of the hook process is used.
  cur = json_string(buf, "cwd", 1)
  if (cur == "\001none" || cur == "" || index(cur, "\n") > 0) cur = "."
  analyze(cmd, 0)
  # Inspecting a body can find more bodies and shells, so loop until none are left. A shell that
  # reads a body runs in a child, so the body starts where the here-document was and its cd does
  # not move anything else.
  b = 0
  while (stdin_shell && b < nbodies) {
    b++
    saved = cur
    cur = body_cur[b]
    analyze(bodies[b], body_depth[b] + 1)
    cur = saved
  }
  if (unsafe && cmd ~ /git/ && cmd ~ /(commit|push)/)
    emit_block("review-gate: the command mentions git commit/push and contains code this hook cannot read (command substitution, a shell reading a script from stdin or a file, another interpreter, unbalanced quotes or deep nesting). Run git commit / git push as a plain command.")
  if (dynamic && cmd ~ /(commit|push)/)
    emit_block("review-gate: the command mentions commit/push and runs a command or git subcommand chosen by a $ expansion or xargs, which this hook cannot inspect. Run git commit / git push as a plain command.")
  if (gitenv && ntargets > 0) block_location(substr(target_list[1], 1, index(target_list[1], "\t") - 1))
  for (t = 1; t <= ntargets; t++) print "target\t" target_list[t]
}
'

if ! analysis=$(printf '%s\n' "$input" | awk "$ANALYZE" 2>/dev/null); then
  # The analyzer itself failed: stay out of the way unless the call may be a target.
  case $input in
    *git*commit* | *git*push*)
      printf '%s\n' "review-gate: could not inspect the command; git commit / git push are blocked until it can be inspected." >&2
      exit 2
      ;;
  esac
  exit 0
fi

block_message=$(printf '%s\n' "$analysis" | sed -n "s/^block${TAB}//p" | head -n 1)
targets=$(printf '%s\n' "$analysis" | sed -n "s/^target${TAB}//p")
[ -n "$block_message$targets" ] || exit 0

block() {
  printf '%s\n' "$@" >&2
  exit 2
}

# DO NOT REMOVE OR WEAKEN: no-verify, commit -n and hooksPath overrides are refused (AGENTS.md).
[ -z "$block_message" ] || block "$block_message"

unknown=$(printf '\001?')

# The repository this hook guards: the project Claude Code was started in (CLAUDE_PROJECT_DIR,
# set for hooks), else the one this script is in. Its worktrees share its git common directory.
project=${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}
common_dir_of() {
  # $1 a directory in a work tree: prints its git common directory, resolved (pwd -P).
  c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  (cd "$c" && pwd -P)
}
project_common=$(common_dir_of "$project") || project_common=

# DO NOT REMOVE OR WEAKEN: every git commit / git push of the call needs a review record, checked
# in the work tree it runs in (each line is "<commit|push><TAB><directory>"; a target that may run
# in several directories is listed once for each). A relative directory is relative to the hook's
# own directory, which is where the command runs when the input has no "cwd".
while IFS="$TAB" read -r target dir; do
  [ -n "$target" ] || continue
  if [ "$dir" = "$unknown" ]; then
    block "review-gate: cannot tell which directory git $target runs in (cd to a computed path, cd -, cd ~, popd)." \
      "Run git $target after a plain 'cd <path> &&', or as 'git -C <path> $target'."
  fi
  if [ ! -d "$dir" ]; then
    block "review-gate: git $target would run in $dir, which does not exist now, so its review record cannot be checked." \
      "Create the directory first, then run git $target in a separate call."
  fi
  # Outside any git work tree, git commit / git push fail on their own: nothing to check.
  root=$(cd "$dir" && git rev-parse --show-toplevel 2>/dev/null) || continue
  # Another repository is out of this hook's reach: its config is not written and its scripts are
  # not run (they are not this project's). A clone of this project elsewhere counts as another
  # repository too, so the call is blocked rather than let through unchecked.
  if [ -z "$project_common" ] || [ "$(common_dir_of "$root" || true)" != "$project_common" ]; then
    block "review-gate: git $target would run in $root, which is not a work tree of this project's repository (${project_common:-unknown})." \
      "This hook checks review records only for this project and its worktrees, so it blocks git $target elsewhere." \
      "Commit or push in that repository outside this Claude Code session."
  fi
  hooks_path=$(git -C "$root" config --get core.hooksPath || true)
  [ -n "$hooks_path" ] || git -C "$root" config core.hooksPath .githooks
  if output=$(cd "$root" && "$root/scripts/review/ledger" check "$target" 2>&1); then
    continue
  fi
  block "$output" "" \
    "review-gate: git $target is blocked until the review record satisfies docs/review-contract.md." \
    "Run the code-reviewer subagent (it follows .agents/skills/code-review/SKILL.md) on the" \
    "$( [ "$target" = commit ] && printf 'staged diff' || printf 'diff against the base branch' ), let it record the round and findings with" \
    "scripts/review/ledger, fix or resolve findings, then retry. Never bypass the gate." \
    "Run 'git add' and 'git commit' as separate commands so the staged diff is the reviewed one."
done <<EOF
$targets
EOF
exit 0
