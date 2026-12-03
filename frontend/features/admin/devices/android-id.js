export function shortAndroidId(value) {
  const id = String(value ?? "");
  return id.length > 5 ? id.slice(-5) : id;
}
