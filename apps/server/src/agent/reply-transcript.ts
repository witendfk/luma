/** Public text is append-only, including failed attempts and later corrections. */
export class ReplyTranscript {
  text = '';
  private attempt = '';
  private separator = '';
  startAttempt() {
    this.attempt = '';
    if (this.text) this.separator = '\n\n补充说明：\n\n';
  }
  append(delta: string): string {
    if (!delta) return '';
    const visible = this.separator + delta;
    this.separator = '';
    this.attempt += delta;
    this.text += visible;
    return visible;
  }
  finish(final: string): string {
    if (final === this.attempt) return '';
    if (final.startsWith(this.attempt)) return this.append(final.slice(this.attempt.length));
    this.startAttempt();
    return this.append(final);
  }
  correction(text: string): string {
    if (!text.trim()) return '';
    const visible = `\n\n更正：${text.trim()}`;
    this.text += visible;
    return visible;
  }
}
