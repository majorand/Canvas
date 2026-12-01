import { floatingWindow } from './floating-window.mjs';

export function initWorkspaceWindows() {
  const browserWindow=floatingWindow(document.getElementById('workspace'),{minimum:{width:360,height:320}});
  document.getElementById('reset-windows').addEventListener('click',()=>browserWindow.dock());
  return browserWindow;
}
