import * as vscode from 'vscode';

export class PrismDiffProvider implements vscode.TextDocumentContentProvider {
  public static readonly scheme = 'blok-diff';
  private static readonly MAX_ENTRIES = 25;
  private contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.emitter.event;

  setContent(uri: vscode.Uri, content: string): void {
    const key = uri.toString();
    if (this.contents.has(key)) {
      this.contents.delete(key);
    }
    this.contents.set(key, content);
    while (this.contents.size > PrismDiffProvider.MAX_ENTRIES) {
      const oldestKey = this.contents.keys().next().value;
      if (!oldestKey) break;
      this.contents.delete(oldestKey);
    }
    this.emitter.fire(uri);
  }

  deleteContent(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  dispose(): void {
    this.emitter.dispose();
    this.contents.clear();
  }
}

export { PrismDiffProvider as BlokDiffProvider };
