export function termiiConfigFromEnv(env = process.env) {
  const baseUrl = env.TERMII_BASE_URL?.trim() ?? "";
  const apiKey = env.TERMII_API_KEY?.trim() ?? "";
  const senderId = env.TERMII_SENDER_ID?.trim() ?? "";
  const channel = (env.TERMII_CHANNEL?.trim() || "dnd").toLowerCase();

  if (!baseUrl && !apiKey && !senderId) return null;
  if (!baseUrl || !apiKey || !senderId) {
    throw new Error("TERMII_BASE_URL, TERMII_API_KEY, and TERMII_SENDER_ID must be configured together");
  }

  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("TERMII_BASE_URL must be a valid HTTPS origin");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("TERMII_BASE_URL must be an HTTPS origin without credentials, path, query, or fragment");
  }
  if (!/^[a-zA-Z0-9]{3,11}$/.test(senderId)) {
    throw new Error("TERMII_SENDER_ID must be 3 to 11 alphanumeric characters");
  }
  if (channel !== "dnd" && channel !== "generic") {
    throw new Error("TERMII_CHANNEL must be dnd or generic");
  }

  return Object.freeze({ baseUrl: url.origin, apiKey, senderId, channel });
}

export class TermiiApiError extends Error {}

export async function sendTermiiSms(config, recipients, message, fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}/api/sms/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        api_key: config.apiKey,
        to: recipients,
        from: config.senderId,
        sms: message,
        type: "plain",
        channel: config.channel,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (cause) {
    throw new TermiiApiError("Could not reach the Termii SMS service", { cause });
  }

  let result;
  try {
    result = await response.json();
  } catch (cause) {
    throw new TermiiApiError("Termii returned an invalid response", { cause });
  }
  if (!response.ok || (typeof result?.code === "string" && result.code.toLowerCase() !== "ok")) {
    throw new TermiiApiError(`Termii rejected the SMS request (HTTP ${response.status})`);
  }
}
