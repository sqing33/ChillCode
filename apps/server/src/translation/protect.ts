// Code spans keep their exact source offsets so neither translation nor batching needs
// placeholders a provider could translate, remove, or reorder.
export interface ProtectedTextPart {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly code: boolean;
  /** False for a code span still streaming, whose closing delimiter has not arrived. */
  readonly complete: boolean;
}

const FENCE_OPEN =
  /^[\t ]*(?:>[\t ]*)*(?:(?:[-+*]|[0-9]+[.)])[\t ]+)?(`{3,}|~{3,})[^\r\n]*(?:\r?\n)?$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const SHELL_LINE =
  /^(?:\$\s*)?(?:(?:npm|pnpm|yarn)\s+(?:run|test|ci|install|add|remove|uninstall|build|start)\b|git\s+(?:status|diff|log|fetch|pull|push|show|branch|checkout|switch|commit|add)\b|(?:curl|wget)\s+-)/;
const SHELL_PROSE =
  /\b(?:and|then|before|after|because|please|shows|prints|returns|failed|succeeded|should|will|can|is|are)\b/;
const QUOTED_PATH = /^("|'|“)(?:[A-Za-z]:[\\/]|\\\\|~?\/|\.\.?\/)/;
const PATH_TOKEN =
  /^(?:https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\|~?\/|\.\.?\/)[^\s<>"'`，。！？；：、]+/;
const FILE_NAME =
  /^[\w@.-]+\.(?:[cm]?js|jsx|tsx?|jsonl?|ya?ml|toml|ini|env|md|py|sh|ps1|cmd|bat|exe|lock|go|rs|cpp|sql|html|css|txt|zstd|png|jpe?g|svg)(?![\w.])/i;
const TRAILING_PUNCTUATION = /[.,;:!?，。！？；：、]+$/;
const CJK_SLASH_PAIRS = /和\/或|输入\/输出|入力\/出力/g;
const EXTENSION_BEFORE_PROSE =
  /\.(?:[cm]?js|jsx|tsx?|jsonl?|ya?ml|toml|ini|env|md|py|sh|ps1|cmd|bat|exe|lock|go|rs|cpp|sql|html|css|txt|zstd|png|jpe?g|svg)(?=(?:然后|接着|并且|之后|後に|してから)[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}$)/iu;
const COMMAND =
  /^(?:(?:npm|pnpm|yarn)\s+(?:run\s+[\w:.-]+|test|ci|install|build|start)|git\s+(?:status|diff|log|fetch|pull|push|show|branch)|(?:python3?|node)\s+[\w./\\:-]+\.(?:py|[cm]?js))(?=$|[\s.,;:!?，。！？；：、)]|--)(?:[ \t]+(?:--?[\w-]+(?:=[\w./\\:@=-]+)?|--|"[^"\r\n]*"|'[^'\r\n]*'))*/;

const BALANCED_DELIMITERS = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
] as const;

export function protectedTextParts(text: string): ReadonlyArray<ProtectedTextPart> {
  const parts: Array<ProtectedTextPart> = [];
  let proseStart = 0;
  let cursor = 0;

  const protect = (start: number, end: number, complete: boolean) => {
    if (start > proseStart) {
      parts.push({
        text: text.slice(proseStart, start),
        start: proseStart,
        end: start,
        code: false,
        complete: true,
      });
    }
    parts.push({ text: text.slice(start, end), start, end, code: true, complete });
    proseStart = end;
    cursor = end;
  };

  const lineEnd = (start: number) => {
    const newline = text.indexOf("\n", start);
    return newline < 0 ? text.length : newline + 1;
  };

  const technicalSpan = (start: number) => {
    const before = text[start - 1] ?? "";
    if (before && /[A-Za-z0-9_\\/]/.test(before)) return 0;
    const rest = text.slice(start);
    // Quotes are part of a path token only when its prefix is unambiguous.
    const quote = QUOTED_PATH.exec(rest)?.[1];
    if (quote) {
      const close = quote === "“" ? "”" : quote;
      const end = text.indexOf(close, start + 1);
      return end < 0 ? text.length - start : end + 1 - start;
    }
    const matched = PATH_TOKEN.exec(rest)?.[0] ?? FILE_NAME.exec(rest)?.[0];
    if (matched) {
      let value = matched.replace(TRAILING_PUNCTUATION, "");
      // Keep balanced URL parentheses, but leave Markdown/prose delimiters out.
      for (const [open, close] of BALANCED_DELIMITERS) {
        while (value.endsWith(close) && value.split(close).length > value.split(open).length) {
          value = value.slice(0, -1);
        }
      }
      // Common CJK pairs use a slash as punctuation. Keep path-shaped tokens
      // and standalone Unicode directory names protected.
      const left = text.slice(Math.max(0, start - 2), start);
      if (
        value.startsWith("/") &&
        !/[.\\/]/.test(value.slice(1).replace(CJK_SLASH_PAIRS, "")) &&
        ((left.endsWith("输入") && value.startsWith("/输出")) ||
          (left.endsWith("入力") && value.startsWith("/出力")) ||
          (left.endsWith("和") && value.startsWith("/或")))
      ) {
        return 0;
      }
      // Split at a known file extension followed by a prose continuation.
      // A URL can legally contain the same text as a slug, so keep it whole.
      if (!/^(?:https?|file):/i.test(value)) {
        const extension = EXTENSION_BEFORE_PROSE.exec(value);
        const extensionText = extension?.[0];
        if (extension && extensionText) {
          value = value.slice(0, extension.index + extensionText.length);
        }
      }
      return value.length;
    }
    const command = COMMAND.exec(rest)?.[0];
    return command ? command.length : 0;
  };

  while (cursor < text.length) {
    if (cursor === 0 || text[cursor - 1] === "\n") {
      const end = lineEnd(cursor);
      const line = text.slice(cursor, end);
      // Treat indented/quoted fences conservatively as code as well.
      const marker = FENCE_OPEN.exec(line)?.[1];
      if (marker) {
        const close = new RegExp(
          `^[\\t ]*(?:>[\\t ]*)*${marker.charAt(0)}{${marker.length},}[\\t ]*(?:\\r?\\n)?$`,
        );
        let stop = end;
        let complete = false;
        while (stop < text.length) {
          const next = lineEnd(stop);
          if (close.test(text.slice(stop, next))) {
            stop = next;
            complete = true;
            break;
          }
          stop = next;
        }
        protect(cursor, stop, complete);
        continue;
      }
      if (INDENTED_CODE.test(line)) {
        protect(cursor, end, end < text.length || line.endsWith("\n"));
        continue;
      }
      if (SHELL_LINE.test(line) && !SHELL_PROSE.test(line)) {
        protect(cursor, end, end < text.length || line.endsWith("\n"));
        continue;
      }
    }
    if (text[cursor] === "`") {
      let slashes = 0;
      for (let index = cursor - 1; index >= 0 && text[index] === "\\"; index--) slashes++;
      if (slashes % 2) {
        cursor++;
        continue;
      }
      let after = cursor + 1;
      while (text[after] === "`") after++;
      const size = after - cursor;
      let next = after;
      let stop = text.length;
      let complete = false;
      while ((next = text.indexOf("`", next)) >= 0) {
        let end = next + 1;
        while (text[end] === "`") end++;
        if (end - next === size) {
          stop = end;
          complete = true;
          break;
        }
        next = end;
      }
      // An unfinished streaming code span must not expose its body as prose.
      protect(cursor, stop, complete);
      continue;
    }
    const technicalLength = technicalSpan(cursor);
    if (technicalLength) {
      protect(cursor, cursor + technicalLength, true);
      continue;
    }
    cursor++;
  }
  if (proseStart < text.length) {
    parts.push({
      text: text.slice(proseStart),
      start: proseStart,
      end: text.length,
      code: false,
      complete: true,
    });
  }
  return parts;
}

const SECRET_PLACEHOLDER = "[REDACTED]";

const PREFIXED_TOKEN =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[bp]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})(?![A-Za-z0-9_-])/g;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const SECRET_ASSIGNMENT =
  /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)(\s*[:=]\s*)(["']?)([^\s"']{12,})\3/gi;
const LONG_RANDOM_TOKEN = /(?<![A-Za-z0-9+/=._~-])[A-Za-z0-9+/=._~-]{40,}(?![A-Za-z0-9+/=._~-])/g;

/** A run of characters is a token only when it carries digits in a shape prose never has. */
const looksRandom = (candidate: string, minimum: number) => {
  const compact = candidate.replace(/[=._~-]/g, "");
  if (compact.length < minimum) return false;
  // A hex digest of this length is never a word.
  if (/^[0-9a-f]+$/i.test(compact)) return true;
  if (!/[0-9]/.test(compact) || !/[A-Za-z]/.test(compact)) return false;
  const digits = (compact.match(/[0-9]/g) ?? []).length;
  if (digits < 6) return false;
  const upper = (compact.match(/[A-Z]/g) ?? []).length;
  const lower = (compact.match(/[a-z]/g) ?? []).length;
  return (upper > 0 && lower > 0) || digits / compact.length > 0.25;
};

// An assignment's name already says "secret", so its value needs a lower bar than free prose.
const looksSecret = (value: string) =>
  /^(?:sk-(?:ant-|proj-)?|ghp_|gho_|github_pat_|xox[bp]-|AKIA)/.test(value) ||
  looksRandom(value, 20);

/** Replaces anything shaped like a credential, so only the redacted copy reaches an external engine. */
export function redactSecrets(text: string): string {
  return text
    .replace(PREFIXED_TOKEN, SECRET_PLACEHOLDER)
    .replace(BEARER_TOKEN, `Bearer ${SECRET_PLACEHOLDER}`)
    .replace(
      SECRET_ASSIGNMENT,
      (match, name: string, separator: string, quote: string, value: string) =>
        looksSecret(value)
          ? `${name}${separator}${quote}${SECRET_PLACEHOLDER}${quote}`
          : match,
    )
    .replace(LONG_RANDOM_TOKEN, (candidate) =>
      looksRandom(candidate, 40) ? SECRET_PLACEHOLDER : candidate,
    );
}
