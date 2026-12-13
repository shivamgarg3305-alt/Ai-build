import type { ReactNode } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { ChatIcon, LibraryIcon, TodayIcon, LifeIcon, MemoryIcon, SettingsIcon, TasksIcon } from './icons';
import { BrowserNotifier } from './BrowserNotifier';
import { RecoveryNotice } from './RecoveryNotice';
import { StatusBanner } from './StatusBanner';

const items: { to: string; label: string; icon: ReactNode; end?: boolean }[] = [
  { to: '/', label: 'Conversation', icon: <ChatIcon />, end: true },
  { to: '/today', label: 'Today', icon: <TodayIcon /> },
  { to: '/memory', label: 'Memory', icon: <MemoryIcon /> },
  { to: '/life', label: 'Life', icon: <LifeIcon /> },
  { to: '/library', label: 'Library', icon: <LibraryIcon /> },
  { to: '/tasks', label: 'Tasks', icon: <TasksIcon /> },
  { to: '/settings', label: 'Settings', icon: <SettingsIcon /> },
];

export function AppShell() {
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="rail">
        {/* Text only: public/icon.svg is the placeholder mark until the approved logo is supplied; it is used only as the installed-app icon. */}
        <div className="brand">EVIE</div>
        <nav className="nav" aria-label="Primary">
          {items.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => (isActive ? 'nav-link is-active' : 'nav-link')}
            >
              {item.icon}
              <span>{item.label}</span>
            </NavLink>
          ))}
        </nav>
      </aside>
      <main id="main" className="stage" tabIndex={-1}>
        <StatusBanner />
        <RecoveryNotice />
        <BrowserNotifier />
        <Outlet />
      </main>
    </div>
  );
}
