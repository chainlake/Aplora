// DEPRECATED: Paired with settings-dialog.tsx. The SettingsDialog
// provider/hook used to be mounted at the StaticConsoleShell root so any
// descendant (Header user menu, kbar shortcut) could open the modal
// dialog. That dialog is gone -- /account/me is the new entry point --
// and so is this context. Safe to `git rm`.
export const deprecatedStub = true;
