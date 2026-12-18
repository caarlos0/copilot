// Shared shell command splitting and tokenization for factory hooks.

export type ShellToken = { value: string; dynamic: boolean; redirect: boolean; skip: boolean; op?: string };

// Extracts `$(...)` and backtick substitutions from a double-quoted or unquoted
// here-document body line.
function extractSubstitutions(text: string, subs: string[]) {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
    } else if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      const stop = end < 0 ? text.length : end;
      subs.push(text.slice(i + 1, stop));
      i = stop;
    } else if (ch === "$" && text[i + 1] === "(") {
      let depth = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === "(") depth++;
        else if (text[j] === ")" && --depth === 0) break;
      }
      subs.push(text.slice(i + 2, j));
      i = j;
    }
  }
}

// Splits a shell script at `; & | `` and newlines outside quotes, so an argument
// such as 'shell(git stash)' or "$(a | b)" stays in its command. A `$(...)`,
// backtick substitution, or unquoted `(...)` subshell is returned in `subs`.
// Preserves `>|` redirects and skips literal here-document bodies (while still
// scanning unquoted here-document bodies for command substitutions).
export function splitShell(line: string) {
  const segs: string[] = [];
  const subs: string[] = [];
  const heredocs: { delim: string; stripTabs: boolean; quoted: boolean }[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && quote !== "'") {
      if (line[i + 1] === "\n") cur += " ";
      else cur += ch + (line[i + 1] ?? "");
      i++;
    } else if (quote === "'") {
      if (ch === "'") quote = "";
      cur += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = "";
      cur += ch;
      if (ch === "`") {
        const end = line.indexOf("`", i + 1);
        const stop = end < 0 ? line.length : end;
        subs.push(line.slice(i + 1, stop));
        cur += line.slice(i + 1, stop + 1);
        i = stop;
      } else if (ch === "$" && line[i + 1] === "(") {
        let depth = 0;
        let j = i + 1;
        for (; j < line.length; j++) {
          if (line[j] === "(") depth++;
          else if (line[j] === ")" && --depth === 0) break;
        }
        subs.push(line.slice(i + 2, j));
        cur += line.slice(i + 1, j + 1);
        i = j;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      cur += "<<";
      let k = i + 2;
      const stripTabs = line[k] === "-";
      if (stripTabs) k++;
      while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
      let delim = "";
      let dq = "";
      let quoted = false;
      for (; k < line.length; k++) {
        const c = line[k];
        if (dq) {
          if (c === dq) dq = "";
          else delim += c;
        } else if (c === "'" || c === '"') {
          dq = c;
          quoted = true;
        } else if (c === "\\" && k + 1 < line.length) {
          quoted = true;
          delim += line[++k];
        } else if (/[\s;&|()<>]/.test(c)) {
          break;
        } else {
          delim += c;
        }
      }
      if (delim) heredocs.push({ delim, stripTabs, quoted });
      i++;
    } else if (ch === "(") {
      let depth = 0;
      let j = i;
      let sq = "";
      for (; j < line.length; j++) {
        const c = line[j];
        if (c === "\\" && sq !== "'") {
          j++;
        } else if (sq) {
          if (c === sq) sq = "";
        } else if (c === "'" || c === '"') {
          sq = c;
        } else if (c === "(") {
          depth++;
        } else if (c === ")" && --depth === 0) {
          break;
        }
      }
      subs.push(line.slice(i + 1, j));
      cur += line.slice(i, j + 1);
      i = j;
    } else if (ch === "&" && line[i + 1] === "&") {
      segs.push(cur);
      cur = "";
      i++;
    } else if (ch === "&" && (line[i + 1] === ">" || cur.endsWith(">") || cur.endsWith("<"))) {
      cur += ch;
    } else if (ch === "&") {
      segs.push(`${cur} &`);
      cur = "";
    } else if (ch === "|" && cur.endsWith(">")) {
      cur += ch;
    } else if (ch === "\n") {
      segs.push(cur);
      cur = "";
      for (let doc = heredocs.shift(); doc && i + 1 < line.length; doc = heredocs.shift()) {
        while (i + 1 < line.length) {
          const nl = line.indexOf("\n", i + 1);
          const end = nl < 0 ? line.length : nl;
          let bodyLine = line.slice(i + 1, end).replace(/\r$/, "");
          if (doc.stripTabs) bodyLine = bodyLine.replace(/^\t+/, "");
          i = end;
          if (bodyLine === doc.delim) break;
          if (!doc.quoted) extractSubstitutions(bodyLine, subs);
        }
      }
    } else if (";|`".includes(ch)) {
      segs.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  segs.push(cur);
  return { segs, subs };
}

// Tokenizes a single shell command segment into words, marking tokens that
// contain unescaped `$` or `` ` `` outside single quotes (`dynamic`), file
// redirection targets (`redirect`), and heredoc delimiters / fd dups (`skip`).
export function tokenizeShell(cmd: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let cur = "";
  let inWord = false;
  let dynamic = false;
  let nextRedirect = false;
  let nextSkip = false;
  let nextOp: string | undefined;
  let quote = "";

  const flush = () => {
    if (!inWord) return;
    tokens.push({ value: cur, dynamic, redirect: nextRedirect, skip: nextSkip, ...(nextOp ? { op: nextOp } : {}) });
    nextOp = undefined;
    cur = "";
    inWord = false;
    dynamic = false;
    nextRedirect = false;
    nextSkip = false;
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\" && i + 1 < cmd.length && '"\\$`\n'.includes(cmd[i + 1])) cur += cmd[++i];
      else {
        if (ch === "$" || ch === "`") dynamic = true;
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
      inWord = true;
      continue;
    }
    if (ch === "#" && !inWord) break;
    if (/\s/.test(ch) || ch === ")") {
      flush();
      continue;
    }
    if (!inWord) {
      const redir = cmd.slice(i).match(/^(?:&>>|&>|(?:\d+)?(?:>>|<>|>\||>&|<<-?|<<<|>|<))/);
      if (redir) {
        const op = redir[0];
        nextSkip = /(?:\d+)?(?:>&|<<-?|<<<)$/.test(op);
        nextRedirect = !nextSkip;
        nextOp = op;
        i += op.length - 1;
        continue;
      }
    } else if (ch === ">" || ch === "<") {
      flush();
      i--;
      continue;
    }
    if (ch === "$" || ch === "`") dynamic = true;
    cur += ch;
    inWord = true;
  }
  flush();
  return tokens;
}
