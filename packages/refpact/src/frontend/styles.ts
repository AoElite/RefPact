/**
 * Stylesheet import extraction for CSS, SCSS, Sass, Less, PostCSS, and Stylus files,
 * plus `<style>` blocks inside `.svelte`, `.vue`, and `.astro` component files.
 *
 * Pure string scanning: reads no files from disk.
 */

/** The stylesheet extensions recognized when `styles: true` is enabled. */
export const STYLE_EXTENSIONS = [".css", ".scss", ".sass", ".less", ".pcss", ".styl"] as const;

/** One `@import`, `@use`, `@forward`, or `<style src="...">` found in a stylesheet or component. */
export interface StyleImport {
  readonly specifier: string;
  readonly line: number;
  readonly column: number;
}

/** Whether a file path has a recognized stylesheet extension. */
export function isStyleFile(file: string): boolean {
  const lower = file.toLowerCase();
  return STYLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Extracts `@import`, `@use`, and `@forward` specifiers from stylesheet source text
 * with 1-based line and column positions, skipping comments and string literals.
 */
export function parseStyleImports(text: string): StyleImport[] {
  const found: StyleImport[] = [];
  let index = 0;
  let line = 1;
  let column = 1;

  const advance = (count = 1): void => {
    for (let i = 0; i < count && index < text.length; i += 1) {
      if (text[index] === "\n") {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
      index += 1;
    }
  };

  const skipBlockComment = (): void => {
    advance(2);
    while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) {
      advance();
    }
    if (index < text.length) {
      advance(2);
    }
  };

  const skipLineComment = (): void => {
    advance(2);
    while (index < text.length && text[index] !== "\n") {
      advance();
    }
  };

  const skipTrivia = (): void => {
    while (index < text.length) {
      const ch = text[index] as string;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
        advance();
      } else if (ch === "/" && text[index + 1] === "*") {
        skipBlockComment();
      } else if (ch === "/" && text[index + 1] === "/") {
        skipLineComment();
      } else {
        break;
      }
    }
  };

  const readQuoted = (): string | undefined => {
    const quote = text[index];
    if (quote !== '"' && quote !== "'") {
      return undefined;
    }
    advance();
    let value = "";
    while (index < text.length) {
      const ch = text[index] as string;
      if (ch === "\\") {
        advance();
        if (index < text.length) {
          value += text[index] as string;
          advance();
        }
        continue;
      }
      if (ch === quote) {
        advance();
        return value;
      }
      if (ch === "\n" || ch === "\r") {
        return undefined;
      }
      value += ch;
      advance();
    }
    return undefined;
  };

  const readUrl = (): string | undefined => {
    if (text.slice(index, index + 4).toLowerCase() !== "url(") {
      return undefined;
    }
    advance(4);
    skipTrivia();
    const quoted = readQuoted();
    if (quoted !== undefined) {
      skipTrivia();
      if (text[index] === ")") {
        advance();
      }
      return quoted;
    }
    let value = "";
    while (index < text.length) {
      const ch = text[index] as string;
      if (ch === ")" || ch === "\n" || ch === "\r") {
        break;
      }
      value += ch;
      advance();
    }
    if (text[index] === ")") {
      advance();
    }
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  };

  while (index < text.length) {
    const ch = text[index] as string;
    if (ch === "/" && text[index + 1] === "*") {
      skipBlockComment();
    } else if (ch === "/" && text[index + 1] === "/") {
      skipLineComment();
    } else if (ch === '"' || ch === "'") {
      readQuoted();
    } else if (ch === "@" && (index === 0 || !isIdentChar(text[index - 1] as string))) {
      const atLine = line;
      const atColumn = column;
      advance();
      const nameStart = index;
      while (index < text.length && isIdentChar(text[index] as string)) {
        advance();
      }
      const keyword = text.slice(nameStart, index).toLowerCase();
      if (keyword === "import" || keyword === "use" || keyword === "forward") {
        skipTrivia();
        const specifier = readQuoted() ?? (keyword === "import" ? readUrl() : undefined);
        if (specifier !== undefined && !isIgnoredStyleSpecifier(specifier)) {
          found.push({ specifier, line: atLine, column: atColumn });
        }
      }
    } else {
      advance();
    }
  }
  return found;
}

/**
 * Extracts stylesheet imports from `<style>` blocks (including `<style src="...">`)
 * of a `.svelte`, `.vue`, or `.astro` component file at their exact line and column.
 */
export function parseComponentStyles(text: string): StyleImport[] {
  const found: StyleImport[] = [];
  const keep: [number, number][] = [];
  const block = /<style\b([^>]*)(?:\/>|>([\s\S]*?)<\/style\s*>)/gi;
  for (let match = block.exec(text); match !== null; match = block.exec(text)) {
    const attributes = match[1] as string;
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i.exec(attributes);
    if (srcMatch !== null) {
      const specifier = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? "").trim();
      if (specifier !== "" && !isIgnoredStyleSpecifier(specifier)) {
        const position = lineAndColumnAt(text, match.index);
        found.push({ specifier, line: position.line, column: position.column });
      }
    }
    const body = match[2];
    if (body !== undefined && body.length > 0) {
      const start = match.index + match[0].indexOf(">") + 1;
      keep.push([start, start + body.length]);
    }
  }
  if (keep.length > 0) {
    let masked = "";
    let at = 0;
    for (const [start, end] of keep.sort((a, b) => a[0] - b[0])) {
      if (start < at) {
        continue;
      }
      masked += text.slice(at, start).replace(/[^\r\n]/g, " ") + text.slice(start, end);
      at = end;
    }
    masked += text.slice(at).replace(/[^\r\n]/g, " ");
    found.push(...parseStyleImports(masked));
  }
  found.sort((a, b) => a.line - b.line || a.column - b.column);
  return found;
}

function isIdentChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "-";
}

function isIgnoredStyleSpecifier(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (trimmed === "") {
    return true;
  }
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("//") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("#") ||
    lower.startsWith("sass:")
  );
}

function lineAndColumnAt(text: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}
