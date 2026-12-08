const URL_WITH_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/?#\s]*@)/gi;

export function redactUrl(url: string): string {
  return url.replace(URL_WITH_USERINFO, "$1***@");
}

export function passwordFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.password.length === 0) {
      return undefined;
    }
    return decodeURIComponent(parsed.password);
  } catch {
    return undefined;
  }
}

export function redactText(text: string): string {
  let redacted = text.replace(URL_WITH_USERINFO, "$1***@");
  const urls = text.match(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi) ?? [];
  for (const url of urls) {
    const password = passwordFromUrl(url);
    if (password !== undefined && password.length > 0) {
      redacted = redacted.split(password).join("***");
    }
  }
  return redacted;
}
