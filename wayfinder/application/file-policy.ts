export function visible(path: string) {
  return path.split("/").every(part => part && !/^[.]|[\\:\x00-\x1f]/.test(part) &&
    !/^(?:node_modules|auth\.json|id_(?:rsa|ed25519|ecdsa))$/i.test(part) &&
    !/(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|api[_-]?keys?)(?:[._-]|$)|\.(?:key|pem|p12|pfx)$/i.test(part));
}

// Only advertise simple relative names, even when the file itself is readable.
export function projectPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && visible(value) &&
    /^[\w@][\w@./+-]*$/.test(value) && !/(?:\bsk-|gh[pousr]_|github_pat_|[a-z0-9]{32})/i.test(value);
}

export function safeText(text: string) {
  return !text.includes("\0") && !/-----BEGIN .*PRIVATE KEY-----/.test(text);
}

export const credential = /(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*["'`][^"'`\s]/i;
