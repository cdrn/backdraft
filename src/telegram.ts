export class Telegram {
  private readonly token = process.env.TG_BOT_TOKEN;
  private readonly chat = process.env.TG_CHAT_ID;

  get enabled(): boolean {
    return !!this.token && !!this.chat;
  }

  async send(text: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const response = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok && (await response.json() as { ok: boolean }).ok) return true;
      console.error('[telegram] sendMessage rejected:', response.status);
    } catch {
      // Never log fetch errors that can contain the bot token in the URL.
      console.error('[telegram] delivery failed');
    }
    return false;
  }
}
