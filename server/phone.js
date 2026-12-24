// "+971 50 123 4567", "00971501234567" and "0501234567" all become "971501234567".
const COUNTRY = process.env.COUNTRY_CODE || "971";
export function phoneDigits(text) {
  let d = String(text ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("0")) d = COUNTRY + d.slice(1);
  return d;
}
