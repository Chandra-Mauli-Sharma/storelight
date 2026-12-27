import * as vscode from 'vscode'
import { allowLine, marks } from './findings'

const SOURCE = 'Storelight'

export function activate(context: vscode.ExtensionContext): void {
  const found = vscode.languages.createDiagnosticCollection('storelight')
  const settings = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('storelight')
  const wanted = (document: vscode.TextDocument): boolean =>
    document.languageId === 'sql' && settings().get('check.enabled', true) && vscode.languages.match({ pattern: settings().get('check.files', '**/*.sql') }, document) > 0

  const look = (document: vscode.TextDocument): vscode.Diagnostic[] => {
    if (!wanted(document)) { found.delete(document.uri); return [] }
    const list = marks(document.getText(), settings().get('check.engine', 'auto')).map((m) => {
      const one = new vscode.Diagnostic(new vscode.Range(m.line, m.from, m.line, m.to), m.message, m.level === 'stop' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information)
      one.source = SOURCE
      one.code = m.rule
      return one
    })
    found.set(document.uri, list)
    return list
  }

  // Typing asks for a new look only after a pause, so a large file is not read on every key.
  const waiting = new Map<string, ReturnType<typeof setTimeout>>()
  const soon = (document: vscode.TextDocument): void => {
    const key = document.uri.toString()
    clearTimeout(waiting.get(key))
    waiting.set(key, setTimeout(() => { waiting.delete(key); look(document) }, 300))
  }

  for (const document of vscode.workspace.textDocuments) look(document)
  context.subscriptions.push(
    found,
    vscode.workspace.onDidOpenTextDocument(look),
    vscode.workspace.onDidChangeTextDocument((e) => soon(e.document)),
    vscode.workspace.onDidCloseTextDocument((d) => { clearTimeout(waiting.get(d.uri.toString())); waiting.delete(d.uri.toString()); found.delete(d.uri) }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('storelight')) for (const document of vscode.workspace.textDocuments) look(document) }),

    vscode.languages.registerCodeActionsProvider('sql', {
      provideCodeActions: (document, _range, { diagnostics }) => diagnostics.filter((d) => d.source === SOURCE && typeof d.code === 'string').map((d) => {
        const rule = d.code as string
        const fix = new vscode.CodeAction(`Storelight: allow this here (${rule})`, vscode.CodeActionKind.QuickFix)
        fix.diagnostics = [d]
        fix.edit = new vscode.WorkspaceEdit()
        fix.edit.insert(document.uri, new vscode.Position(d.range.start.line, 0), allowLine(document.getText(), d.range.start.line, rule))
        return fix
      }),
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),

    vscode.commands.registerCommand('storelight.checkFile', () => {
      const document = vscode.window.activeTextEditor?.document
      if (!document || document.languageId !== 'sql') return void vscode.window.showInformationMessage('Open a SQL file first.')
      const list = look(document)
      if (!wanted(document)) return void vscode.window.showInformationMessage('The check is turned off for this file in the settings of Storelight.')
      const stops = list.filter((d) => d.severity === vscode.DiagnosticSeverity.Warning).length
      if (!list.length) return void vscode.window.showInformationMessage('Storelight found nothing that loses data or stops an app in this file.')
      void vscode.window.showWarningMessage(`Storelight: ${stops} to stop for and ${list.length - stops} to look at in this file.`, 'Show them').then((pick) => { if (pick) void vscode.commands.executeCommand('workbench.actions.view.problems') })
    }),

    vscode.commands.registerCommand('storelight.open', () => {
      const terminal = vscode.window.createTerminal('Storelight')
      terminal.show()
      terminal.sendText('npx -y storelight@latest')
    }),
  )

  // Editors before 1.101, and some that are built on VS Code, have no place for MCP servers.
  if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
    context.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider('storelight.mcp', {
      provideMcpServerDefinitions: () => {
        if (!settings().get('mcp.enabled', true)) return []
        const run = ['-y', 'storelight@latest', '--mcp']
        return [process.platform === 'win32' ? new vscode.McpStdioServerDefinition('Storelight', 'cmd', ['/c', 'npx', ...run]) : new vscode.McpStdioServerDefinition('Storelight', 'npx', run)]
      },
    }))
  }
}

export function deactivate(): void {}
