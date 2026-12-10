import { Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { AuthGate } from './components/AuthGate';
import { ConversationPage } from './pages/ConversationPage';
import { FamilyPage } from './pages/FamilyPage';
import { LibraryPage } from './pages/LibraryPage';
import { TodayPage } from './pages/TodayPage';
import { LifePage } from './pages/LifePage';
import { MemoryPage } from './pages/MemoryPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { SettingsPage } from './pages/SettingsPage';
import { TasksPage } from './pages/TasksPage';

export function App() {
  // Family legacy: the family view is a separate, read-only area with its own sign-in and session. It is never behind
  // the owner's sign-in, and the owner's app is never reachable through it.
  const { pathname } = useLocation();
  if (pathname === '/family' || pathname.startsWith('/family/')) return <FamilyPage />;
  return (
    <AuthGate>
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<ConversationPage />} />
        <Route path="today" element={<TodayPage />} />
        <Route path="memory" element={<MemoryPage />} />
        <Route path="life" element={<LifePage />} />
        <Route path="library" element={<LibraryPage />} />
        <Route path="tasks" element={<TasksPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
    </AuthGate>
  );
}
