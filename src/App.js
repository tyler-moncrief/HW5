import { useState } from 'react';
import Auth from './components/Auth';
import Chat from './components/Chat';
import YouTubeDownload from './components/YouTubeDownload';
import './App.css';

const USER_STORAGE_KEY = 'chatapp_user';

const normalizeUser = (value) => {
  if (!value) return null;
  if (typeof value === 'string') {
    // Backward compatibility for previously stored plain username values.
    return { username: value, firstName: '', lastName: '' };
  }
  const username = value.username || '';
  if (!username) return null;
  return {
    username,
    firstName: value.firstName || '',
    lastName: value.lastName || '',
  };
};

function App() {
  const [user, setUser] = useState(() => {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    if (!raw) return null;
    try {
      return normalizeUser(JSON.parse(raw));
    } catch {
      return normalizeUser(raw);
    }
  });
  const [activeTab, setActiveTab] = useState('chat');

  const handleLogin = (nextUser) => {
    const normalized = normalizeUser(nextUser);
    if (!normalized) return;
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(normalized));
    setUser(normalized);
  };

  const handleLogout = () => {
    localStorage.removeItem(USER_STORAGE_KEY);
    setUser(null);
    setActiveTab('chat');
  };

  if (user) {
    return (
      <div className="app-auth-shell">
        <div className="app-tabs">
          <button
            type="button"
            className={`app-tab ${activeTab === 'chat' ? 'active' : ''}`}
            onClick={() => setActiveTab('chat')}
          >
            Chat
          </button>
          <button
            type="button"
            className={`app-tab ${activeTab === 'youtube-download' ? 'active' : ''}`}
            onClick={() => setActiveTab('youtube-download')}
          >
            YouTube Channel Download
          </button>
        </div>
        {activeTab === 'chat' ? (
          <Chat user={user} onLogout={handleLogout} />
        ) : (
          <YouTubeDownload />
        )}
      </div>
    );
  }
  return <Auth onLogin={handleLogin} />;
}

export default App;
