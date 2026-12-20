import * as vscode from 'vscode';
import { PrismChatController } from './chatPanel';
import { PrismDiffProvider } from './diffProvider';
import { McpManager } from './mcpManager';
import { PrismStorage } from './storage';

let mcpManager: McpManager | undefined;
let controller: PrismChatController | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const storage = new PrismStorage(context);
  mcpManager = new McpManager();
  const diffProvider = new PrismDiffProvider();
  controller = new PrismChatController(
    context,
    storage,
    mcpManager,
    diffProvider
  );

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      PrismDiffProvider.scheme,
      diffProvider
    ),
    diffProvider
  );

  // Status bar quick launcher (bottom-right)
  const statusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBtn.text = '$(sparkle) Blok-Chat';
  statusBtn.tooltip = 'Otwórz Blok-Chat (Ctrl+Shift+L)';
  statusBtn.command = 'blokChat.openChat';
  statusBtn.show();
  context.subscriptions.push(statusBtn);

  context.subscriptions.push(
    vscode.commands.registerCommand('blokChat.openChat', () => {
      const defaultBeside = vscode.workspace
        .getConfiguration('blokChat')
        .get<boolean>('defaultOpenBeside', false);
      controller?.open(defaultBeside);
    }),
    vscode.commands.registerCommand('blokChat.openChatBeside', () => {
      controller?.open(true);
    }),
    vscode.commands.registerCommand('blokChat.sendSelection', () => {
      controller?.attachSelectionToChat(true);
    }),
    vscode.commands.registerCommand('blokChat.sendActiveFile', () => {
      controller?.attachActiveFileToChat(true);
    }),
    vscode.commands.registerCommand('blokChat.sendProblems', () => {
      controller?.attachProblemsToChat(true);
    })
  );
}

export function deactivate(): void {
  controller?.dispose();
  mcpManager?.dispose();
}
