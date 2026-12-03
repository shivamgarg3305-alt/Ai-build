import type { ReactNode } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { ChatIcon, LifeIcon, MemoryIcon, SettingsIcon, TasksIcon } from './icons';
import { RecoveryNotice } from './RecoveryNotice';

const items: { to: string; label: string; icon: ReactNode; end?: boolean }[] = [
  { to: '/', label: 'Conversation', icon: <ChatIcon />, end: true },
  { to: '/memory', label: 'Memory', icon: <MemoryIcon /> },
  { to: '/life', label: 'Life', icon: <LifeIcon /> },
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
        {/* Text only: the approved PAPPU logo is not in the repository yet, so no mark is shown here. */}
        <div className="brand">Assistant</div>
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
        <RecoveryNotice />
        <Outlet />
      </main>
    </div>
  );
}
