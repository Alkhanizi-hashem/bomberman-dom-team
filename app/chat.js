import { store } from './store.js';
import { runtime } from './runtime.js';

let messageCounter = 0;

export function appendMessage(message) {
  const chat = store.getState().chat;
  chat.messages.push({
    id: message.id || `msg-${messageCounter++}`,
    ...message,
  });
  if (chat.messages.length > 120) {
    chat.messages.shift();
  }
  store.setState({ chat });
}

export function sendChat() {
  const state = store.getState();
  const text = state.chatDraft.trim();
  if (!text) return;
  if (runtime.gameSocket) {
    runtime.gameSocket.send(JSON.stringify({ type: 'chat', text }));
  }
  store.setState({ chatDraft: '' });
}

export function connectChat() {
  const chat = store.getState().chat;
  chat.connected = true;
  chat.status = 'connected';
  store.setState({ chat });
}

export function disconnectChat() {
  const chat = store.getState().chat;
  chat.connected = false;
  chat.status = 'offline';
  store.setState({ chat });
}

export function resetChat() {
  store.setState({
    chat: {
      connected: false,
      status: 'offline',
      messages: [],
    },
    chatDraft: '',
  });
}

export function syncLobbyJoinMessages(players, localPlayerId) {
  const chat = store.getState().chat;
  const preservedMessages = chat.messages.filter((message) => message.type !== 'system-join');
  const joinMessages = players
    .filter((player) => player.id !== localPlayerId)
    .map((player) => ({
      id: `system-join-${player.id}`,
      type: 'system-join',
      name: '',
      text: `${player.nickname} joined`,
    }));

  store.setState({
    chat: {
      ...chat,
      messages: [...joinMessages, ...preservedMessages].slice(-120),
    },
  });
}
