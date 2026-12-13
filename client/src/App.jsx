import { useEffect, useMemo, useRef, useState } from "react";
import { createSocket } from "./services/socket.js";
import { request } from "./services/api.js";
import { createWorkspaceSession, isWorkspaceSelectionError, selectAvailableWorkspace, sendWorkspaceMessage } from "./services/workspaceSession.js";
import { getId } from "./lib/format.js";
import AuthScreen from "./components/AuthScreen.jsx";
import Modal from "./components/Modal.jsx";
import Sidebar from "./components/Sidebar.jsx";
import ChatHeader from "./components/ChatHeader.jsx";
import MessageList from "./components/MessageList.jsx";
import MessageComposer from "./components/MessageComposer.jsx";
import ChannelModal from "./components/Modals/ChannelModal.jsx";
import MembersModal from "./components/Modals/MembersModal.jsx";
import GroupModal from "./components/Modals/GroupModal.jsx";
import InviteModal from "./components/Modals/InviteModal.jsx";
import WorkspaceModal from "./components/Modals/WorkspaceModal.jsx";
import MembershipModal from "./components/Modals/MembershipModal.jsx";
import {
  Bell,
  ChevronDown,
  Hash,
  LogOut,
  Menu,
  MessageCircle,
  MoreHorizontal,
  Paperclip,
  Palette,
  PanelLeftOpen,
  Plus,
  Search,
  Send,
  Settings,
  Sparkles,
  Terminal,
  UserPlus,
  Users,
  X,
} from "lucide-react";

const iconForChannel = (icon) => {
  if (icon === "palette") return Palette;
  if (icon === "terminal") return Terminal;
  return Sparkles;
};

const formatTime = (date) =>
  new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(
    new Date(date),
  );
const formatDate = (date) =>
  new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(
    new Date(date),
  );



function App() {
  const [user, setUser] = useState(null);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState("");
  const [workspaces, setWorkspaces] = useState([]);
  const [workspaceSession] = useState(createWorkspaceSession);
  const workspaceListRequest = useRef(0);
  const workspaceLoadRequest = useRef(0);
  const socketView = useRef(null);
  const [profileStatus, setProfileStatus] = useState("Available");
  const [authLoading, setAuthLoading] = useState(true);
  const [sessionError, setSessionError] = useState("");
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [startupMessage, setStartupMessage] = useState("Checking your session…");
  const [startupError, setStartupError] = useState("");
  const [messageLoadError, setMessageLoadError] = useState("");
  const [channels, setChannels] = useState([]);
  const [messages, setMessages] = useState([]);
  const [people, setPeople] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const notificationRequest = useRef(null);
  const revokedWorkspaces = useRef(new Set());
  const [unreadCounts, setUnreadCounts] = useState({});
  const [activeChannelId, setActiveChannelId] = useState("");
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [searchResults, setSearchResults] = useState(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [panel, setPanel] = useState(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [socket, setSocket] = useState(null);
  const [socketStatus, setSocketStatus] = useState("connecting");
  const [typingUsers, setTypingUsers] = useState([]);
  const [pendingUploads, setPendingUploads] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [replyTarget, setReplyTarget] = useState(null);
  const [nextCursor, setNextCursor] = useState(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const typingTimer = useRef(null);
  const uploadInput = useRef(null);
  const messageAreaRef = useRef(null);
  const activeConversationIdRef = useRef("");
  const knownConversationIds = useRef(new Set());

  const activeWorkspace = workspaces.find((workspace) => getId(workspace) === activeWorkspaceId);
  const activeWorkspaceName = activeWorkspace?.name || "Workspaces";
  const ownerNames = activeWorkspace?.members.filter(({ role }) => role === "owner")
    .map(({ userId }) => userId?.name).filter(Boolean).join(", ");
  const roleLabels = new Map(activeWorkspace?.members.map(({ userId, role }) =>
    [getId(userId), role === "owner" ? "Owner" : role === "member" ? "Member" : ""]));
  const activeChannel =
    channels.find((channel) => getId(channel) === activeChannelId) || null;
  const conversationLabel = (conversation) => {
    if (!conversation) return "Messages";
    if (conversation.type === "dm") {
      const otherId = (conversation.memberIds || []).map(String).find((id) => id !== getId(user));
      return people.find((person) => getId(person) === otherId)?.name || "Direct message";
    }
    return conversation.name || "Group conversation";
  };
  const visibleMessages = useMemo(() => {
    if (!search.trim()) return messages;
    if (searchResults) return searchResults;
    return messages.filter((message) =>
      `${message.authorName} ${message.body}`
        .toLowerCase()
        .includes(search.toLowerCase()),
    );
  }, [messages, search, searchResults]);
  const unreadCount = notifications.filter(
    (notification) => !notification.read,
  ).length;
  const teammates = people.filter((person) => getId(person) !== getId(user));
  const firstUnreadMessage = messages.find((message) =>
    message.authorId !== getId(user) && !(message.readBy || []).map(String).includes(getId(user)),
  );

  useEffect(() => {
    activeConversationIdRef.current = activeChannelId;
  }, [activeChannelId]);

  useEffect(() => {
    if (activeChannelId || !channels.length) return;
    const fallback = channels.find((conversation) => conversation.type === "channel") || channels[0];
    activeConversationIdRef.current = getId(fallback);
    setActiveChannelId(activeConversationIdRef.current);
  }, [channels, activeChannelId]);

  const setAccount = (account) => {
    revokedWorkspaces.current.clear();
    workspaceSession.start(account?.id);
    setUser(account);
  };

  const selectWorkspace = (workspace) => {
    const workspaceId = getId(workspace);
    const accountId = workspaceSession.current.account?.id;
    if (!accountId) return;
    const key = `relay_active_workspace_${accountId}`;
    if (workspaceId) localStorage.setItem(key, workspaceId);
    else localStorage.removeItem(key);

    if (!workspaceSession.select(workspaceId)) return;
    setActiveWorkspaceId(workspaceId);
    knownConversationIds.current.clear();
    activeConversationIdRef.current = "";
    setActiveChannelId("");
    setChannels([]);
    setPeople([]);
    setMessages([]);
    setUnreadCounts({});
    setSearch("");
    setSearchResults(null);
    setSearchBusy(false);
    setTypingUsers([]);
    setReplyTarget(null);
    setNextCursor(null);
    setLoadingOlder(false);
    setMessageLoadError("");
    setStartupError("");
  };

  const protectedViewIsCurrent = (view) => workspaceSession.isCurrent(view) && !revokedWorkspaces.current.has(view.workspaceId);

  const refreshWorkspaceList = async (account, view = workspaceSession.current) => {
    const sequence = ++workspaceListRequest.current;
    const stillCurrent = () => workspaceSession.isCurrent(view) && sequence === workspaceListRequest.current;
    try {
      const data = await request("/api/workspaces", { workspaceId: null, timeoutMs: 70000 });
      if (!stillCurrent()) return;
      const available = data.workspaces || [];
      for (const workspace of available) revokedWorkspaces.current.delete(getId(workspace));
      setWorkspaces(available);
      const saved = view.workspaceId || localStorage.getItem(`relay_active_workspace_${account.id}`);
      const selected = selectAvailableWorkspace(available, saved, account.workspaceId);
      selectWorkspace(selected);
      if (!selected) setStartupError("Join a workspace from the Workspaces menu, or retry to check for invitations.");
      return selected;
    } catch (error) {
      if (stillCurrent()) setStartupError(error.message || "Could not load your workspaces.");
    }
  };

  const refreshNotifications = async (view = workspaceSession.current) => {
    const pending = { live: [] };
    notificationRequest.current = pending;
    const current = () => notificationRequest.current === pending && workspaceSession.isSameAccount(view);
    try {
      const data = await request("/api/notifications", { workspaceId: null, timeoutMs: 70000 });
      if (!current()) return;
      const list = data.notifications || [];
      const ids = new Set(list.map(getId));
      setNotifications([...pending.live.filter((entry) => !ids.has(getId(entry))), ...list]
        .filter((entry) => !entry.workspaceId || !revokedWorkspaces.current.has(String(entry.workspaceId))).slice(0, 20));
    } catch (error) {
      if (current()) setNotice(error.message);
    } finally {
      if (notificationRequest.current === pending) notificationRequest.current = null;
    }
  };

  const loadWorkspace = async (channelId = activeChannelId) => {
    const view = workspaceSession.current;
    if (!view.workspaceId) return;
    const sequence = ++workspaceLoadRequest.current;
    const stillCurrent = () => protectedViewIsCurrent(view) && sequence === workspaceLoadRequest.current;
    const options = { workspaceId: view.workspaceId, timeoutMs: 70000 };
    setBusy(true);
    setStartupError("");
    setStartupMessage("Loading your workspace…");
    try {
      const channelData = await request("/api/conversations", options);
      if (!stillCurrent()) return;
      const nextChannels = channelData.conversations || [];
      const currentChannelId = activeConversationIdRef.current;
      const nextSelection = nextChannels.find((item) => getId(item) === channelId)
        || nextChannels.find((item) => getId(item) === currentChannelId)
        || nextChannels.find((item) => item.type === "channel" && item.name === "general")
        || nextChannels.find((item) => item.type === "channel")
        || nextChannels[0];
      const nextChannelId = getId(nextSelection);
      knownConversationIds.current = new Set(nextChannels.map(getId));
      setChannels(nextChannels);
      if (nextChannelId !== currentChannelId) {
        activeConversationIdRef.current = nextChannelId;
        setActiveChannelId(nextChannelId);
        setMessages([]);
        setReplyTarget(null);
        setNextCursor(null);
      }
      const [peopleData, unreadData] = await Promise.all([
        request("/api/people", options),
        request("/api/conversations/unread-counts", options),
      ]);
      if (!stillCurrent()) return;
      setPeople(peopleData.people || []);
      setUnreadCounts(unreadData.counts || {});
    } catch (error) {
      if (!stillCurrent()) return;
      setStartupError(error.message || "Could not load your workspace.");
      if (isWorkspaceSelectionError(error)) void refreshWorkspaceList(user, view);
    } finally {
      if (stillCurrent()) {
        setBusy(false);
        setStartupMessage("");
      }
    }
  };

  const retryWorkspace = async () => {
    const view = workspaceSession.current;
    setBusy(true);
    setStartupMessage("Retrying workspace connection…");
    const selected = await refreshWorkspaceList(user, view);
    if (!workspaceSession.isCurrent(view)) return;
    if (selected) {
      const currentSocket = socketView.current?.client;
      if (currentSocket && !currentSocket.active) currentSocket.connect();
      await loadWorkspace();
    } else {
      setBusy(false);
      setStartupMessage("");
    }
  };

  useEffect(() => {
    let active = true;
    const token = localStorage.getItem("relay_token");
    if (!token) {
      setAuthLoading(false);
      setStartupMessage("");
      return () => { active = false; };
    }
    setAuthLoading(true);
    setSessionError("");
    setStartupMessage("Checking your session…");
    const wakeTimer = window.setTimeout(() => {
      if (active) setStartupMessage("Waking up server (free hosting can take up to 50–60 seconds)…");
    }, 1800);
    const restoreSession = async () => {
      try {
        const data = await request("/api/me", { workspaceId: null, timeoutMs: 70000 });
        if (active) {
          localStorage.setItem("relay_user_id", data.user.id);
          setAccount(data.user);
        }
      } catch (error) {
        if (active && error.status === 401) {
          localStorage.removeItem("relay_token");
          localStorage.removeItem("relay_user_id");
        } else if (active) setSessionError(error.message || "Could not reconnect to the server.");
      } finally {
        window.clearTimeout(wakeTimer);
        if (active) {
          setAuthLoading(false);
          setStartupMessage("");
        }
      }
    };
    void restoreSession();
    return () => {
      active = false;
      window.clearTimeout(wakeTimer);
    };
  }, [sessionAttempt]);

  useEffect(() => {
    setProfileStatus(user?.status || "Available");
  }, [user?.id]);

  useEffect(() => {
    if (!user || !activeWorkspaceId) return undefined;
    const view = workspaceSession.current;
    const client = createSocket(localStorage.getItem("relay_token"), view.workspaceId);
    socketView.current = { client, view };
    setSocketStatus("connecting");
    setSocket(client);
    const current = (handler) => (...args) => {
      if (workspaceSession.isCurrent(view) && socketView.current?.client === client) handler(...args);
    };
    let connectedBefore = false;
    const onConnect = () => {
      setSocketStatus("connected");
      if (connectedBefore) {
        void refreshWorkspaceList(user, view);
        void refreshNotifications(view);
      }
      connectedBefore = true;
    };
    const onDisconnect = () => setSocketStatus("reconnecting");
    const onConnectError = (error) => {
      setSocketStatus("reconnecting");
      if (isWorkspaceSelectionError(error)) {
        setStartupError(error.message);
        setNotifications((current) => current.filter((item) => String(item.workspaceId) !== view.workspaceId));
        void refreshNotifications(view);
        void refreshWorkspaceList(user, view);
      }
    };
    const onPresence = (updated) => {
      setPeople((current) => current.map((person) =>
        getId(person) === getId(updated) ? { ...person, ...updated } : person,
      ));
    };
    const onConversationAvailable = (conversation) => {
      if (String(conversation.workspaceId) !== view.workspaceId) return;
      knownConversationIds.current.add(getId(conversation));
      setChannels((current) => current.some((item) => getId(item) === getId(conversation))
        ? current.map((item) => getId(item) === getId(conversation) ? conversation : item)
        : [conversation, ...current]);
    };
    const onConversationNew = (conversation) => {
      if (String(conversation.workspaceId) !== view.workspaceId) return;
      knownConversationIds.current.add(getId(conversation));
      setChannels((current) => current.some((item) => getId(item) === getId(conversation)) ? current : [conversation, ...current]);
    };
    const onWorkspaceUpdated = ({ workspace, membershipChange }) => {
      if (!workspace) return;
      if (revokedWorkspaces.current.has(getId(workspace))) {
        void refreshWorkspaceList(user, view);
        return;
      }
      setWorkspaces((current) => current.some((item) => String(item._id) === String(workspace._id))
        ? current.map((item) => String(item._id) === String(workspace._id) ? workspace : item)
        : [...current, workspace].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)));
      if (String(workspace._id) === view.workspaceId) {
        setPeople((workspace.members || []).map((member) => member.userId).filter(Boolean).map((person) => ({ ...person, id: getId(person) })));
        if (membershipChange === "removed") void loadWorkspace();
      } else if (membershipChange !== "removed") {
        setNotice(`You were added to ${workspace.name}. Switch to it from the workspace menu.`);
      }
    };
    const onConversationUpdated = (conversation) => {
      if (String(conversation.workspaceId) !== view.workspaceId) return;
      setChannels((current) => current.map((item) => getId(item) === getId(conversation) ? conversation : item));
    };
    const onWorkspaceRemoved = async ({ workspaceId }) => {
      const lock = revokedWorkspaces.current;
      lock.add(workspaceId);
      workspaceListRequest.current++;
      try {
        const { workspaces: allowed = [] } = await request("/api/workspaces", { workspaceId: null, cache: "no-store", timeoutMs: 70000 });
        if (!workspaceSession.isSameAccount(view)) return;
        if (allowed.some((workspace) => getId(workspace) === workspaceId)) {
          lock.delete(workspaceId);
          if (workspaceSession.isCurrent(view) && view.workspaceId === workspaceId) client.disconnect().connect();
          return;
        }
        workspaceListRequest.current++;
        const active = workspaceSession.current;
        const key = `relay_active_workspace_${active.account.id}`;
        if (localStorage.getItem(key) === workspaceId) localStorage.removeItem(key);
        setWorkspaces(allowed);
        setNotifications((current) => current.filter((item) => String(item.workspaceId) !== workspaceId));
        if (active.workspaceId === workspaceId) {
          window.clearTimeout(typingTimer.current);
          setDraft("");
          setPanel(null);
          selectWorkspace(selectAvailableWorkspace(allowed, "", user.workspaceId));
          if (!allowed.length) setStartupError("Join a workspace from the Workspaces menu.");
        }
        void refreshNotifications(active);
        setNotice("Your workspace membership ended. See Notifications for any decision notice.");
      } catch (error) {
        if (workspaceSession.isSameAccount(view)) {
          const active = workspaceSession.current;
          setWorkspaces((current) => current.filter((item) => getId(item) !== workspaceId));
          setNotifications((current) => current.filter((item) => String(item.workspaceId) !== workspaceId));
          if (active.workspaceId === workspaceId) {
            window.clearTimeout(typingTimer.current);
            setDraft("");
            setPanel(null);
            selectWorkspace(null);
          }
          setNotice(error.message || "Workspace access could not be refreshed.");
        }
      }
    };
    const onConversationRemoved = ({ conversationId }) => {
      setNotifications((current) => current.filter((item) => String(item.conversationId) !== conversationId));
      void refreshNotifications(view);
      if (!knownConversationIds.current.delete(conversationId)) return;
      setChannels((current) => current.filter((item) => getId(item) !== conversationId));
      if (activeConversationIdRef.current === conversationId) {
        activeConversationIdRef.current = "";
        setActiveChannelId("");
        setMessages([]);
      }
    };
    const onNotification = (notification) => {
      if (notification.workspaceId && revokedWorkspaces.current.has(String(notification.workspaceId))) return;
      const pending = notificationRequest.current;
      if (pending && !pending.live.some((item) => getId(item) === getId(notification))) {
        pending.live = [notification, ...pending.live].slice(0, 20);
      }
      setNotifications((current) => current.some((item) => getId(item) === getId(notification))
        ? current
        : [notification, ...current].slice(0, 20));
    };
    const listeners = {
      connect: onConnect,
      disconnect: onDisconnect,
      connect_error: onConnectError,
      "presence:update": onPresence,
      "conversation:available": onConversationAvailable,
      "conversation:new": onConversationNew,
      "workspace:updated": onWorkspaceUpdated,
      "workspace:membership-removed": onWorkspaceRemoved,
      "conversation:updated": onConversationUpdated,
      "conversation:removed": onConversationRemoved,
      "notification:new": onNotification,
    };
    const guarded = Object.entries(listeners).map(([event, handler]) => [event, current(handler)]);
    for (const [event, handler] of guarded) client.on(event, handler);
    return () => {
      for (const [event, handler] of guarded) client.off(event, handler);
      client.disconnect();
      if (socketView.current?.client === client) socketView.current = null;
      setSocket((existing) => existing === client ? null : existing);
    };
  }, [user?.id, activeWorkspaceId]);

  useEffect(() => {
    const term = search.trim();
    const view = workspaceSession.current;
    setSearchResults(null);
    if (!user || !view.workspaceId || term.length < 2) {
      setSearchBusy(false);
      return undefined;
    }
    let alive = true;
    const current = () => alive && protectedViewIsCurrent(view);
    setSearchBusy(true);
    const timer = window.setTimeout(() => {
      request(`/api/search/messages?q=${encodeURIComponent(term)}`, { workspaceId: view.workspaceId })
        .then((data) => { if (current()) setSearchResults(data.messages || []); })
        .catch((error) => { if (current()) setNotice(error.message); })
        .finally(() => { if (current()) setSearchBusy(false); });
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [user?.id, activeWorkspaceId, search]);

  useEffect(() => {
    if (!user) return;
    const view = workspaceSession.current;
    setBusy(true);
    setStartupError("");
    const wakeTimer = window.setTimeout(() => {
      if (workspaceSession.isCurrent(view)) setStartupMessage("Waking up server (free hosting can take up to 50–60 seconds)…");
    }, 1800);
    void refreshWorkspaceList(user, view).finally(() => {
      window.clearTimeout(wakeTimer);
      if (workspaceSession.isCurrent(view)) {
        setBusy(false);
        setStartupMessage("");
      }
    });
    void refreshNotifications(view);
    return () => window.clearTimeout(wakeTimer);
  }, [user?.id]);

  useEffect(() => {
    if (user && activeWorkspaceId) void loadWorkspace("");
  }, [user?.id, activeWorkspaceId]);

  // A removed account with no other workspace cannot receive socket events.
  useEffect(() => {
    if (!user || activeWorkspaceId || !startupError) return;
    const view = workspaceSession.current;
    let checking = false;
    const check = async () => {
      if (checking || document.hidden || !workspaceSession.isCurrent(view)) return;
      checking = true;
      await Promise.all([refreshWorkspaceList(user, view), refreshNotifications(view)]);
      checking = false;
    };
    const timer = window.setInterval(check, 15000);
    window.addEventListener("focus", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [user?.id, activeWorkspaceId, startupError]);

  useEffect(() => {
    if (!user || !activeWorkspaceId || !activeChannelId) return undefined;
    const view = workspaceSession.current;
    let alive = true;
    const current = () => alive && protectedViewIsCurrent(view) && activeConversationIdRef.current === activeChannelId;
    setShowJumpLatest(false);
    setMessageLoadError("");
    setBusy(true);
    request(`/api/channels/${activeChannelId}/messages?limit=30`, { timeoutMs: 70000, workspaceId: view.workspaceId })
      .then((data) => {
        if (current()) {
          setMessages(data.messages || []);
          setUnreadCounts((current) => ({ ...current, [activeChannelId]: data.unreadCount || 0 }));
        }
      })
      .catch((error) => { if (current()) setMessageLoadError(error.message); })
      .finally(() => { if (current()) setBusy(false); });
    setTypingUsers([]);
    if (!socket || socketView.current?.view !== view) return () => { alive = false; };
    const acceptsEvent = () => current() && socketView.current?.client === socket;
    const handleNewMessage = (message) => {
      if (!acceptsEvent()) return;
      if (String(message.channelId) !== activeChannelId) return;
      if (message.authorId !== getId(user) && socket.connected) {
        socket.emit("message:read", { conversationId: activeChannelId, messageIds: [getId(message)] });
      }
      setMessages((current) => {
        if (current.some((item) => getId(item) === getId(message))) return current;
        const pending = current.find((item) => item.clientMessageId && item.clientMessageId === message.clientMessageId);
        if (pending) return current.map((item) => getId(item) === getId(pending) ? { ...message, deliveryState: "sent" } : item);
        return [...current, message];
      });
    };
    const handleUpdatedMessage = (message) => {
      if (!acceptsEvent()) return;
      if (String(message.channelId) !== activeChannelId) return;
      setMessages((current) => current.map((item) => getId(item) === getId(message) ? message : item));
    };
    const handleTyping = (event) => {
      if (!acceptsEvent()) return;
      if (event.conversationId !== activeChannelId || getId(event.user) === getId(user)) return;
      setTypingUsers((current) => event.active
        ? [...new Map([...current, event.user].map((person) => [getId(person), person])).values()]
        : current.filter((person) => getId(person) !== getId(event.user)));
    };
    const handleReceipt = (event) => {
      if (!acceptsEvent()) return;
      if (event.conversationId !== activeChannelId) return;
      const readIds = new Set((event.messageIds || []).map(String));
      setMessages((current) => current.map((message) => readIds.has(getId(message)) ? {
        ...message,
        readBy: [...new Set([...(message.readBy || []).map(String), event.userId])],
      } : message));
    };
    socket.on("message:new", handleNewMessage);
    socket.on("message:updated", handleUpdatedMessage);
    socket.on("user:typing", handleTyping);
    socket.on("receipt:read", handleReceipt);
    return () => {
      alive = false;
      socket.off("message:new", handleNewMessage);
      socket.off("message:updated", handleUpdatedMessage);
      socket.off("user:typing", handleTyping);
      socket.off("receipt:read", handleReceipt);
    };
  }, [user?.id, activeWorkspaceId, activeChannelId, socket, socketStatus]);

  useEffect(() => {
    const view = workspaceSession.current;
    if (!socket?.connected || !user || socketView.current?.view !== view) return undefined;
    const acceptsEvent = () => protectedViewIsCurrent(view) && socketView.current?.client === socket;
    const conversationIds = channels.map(getId).filter(Boolean);
    conversationIds.forEach((conversationId) => socket.emit("conversation:join", { conversationId }));
    const onMessage = (message) => {
      const conversationId = String(message.channelId);
      if (!acceptsEvent() || !knownConversationIds.current.has(conversationId) || conversationId === activeConversationIdRef.current || message.authorId === getId(user)) return;
      setUnreadCounts((current) => ({ ...current, [conversationId]: (current[conversationId] || 0) + 1 }));
    };
    const onReceipt = (event) => {
      if (acceptsEvent() && knownConversationIds.current.has(event.conversationId) && event.userId === getId(user)) setUnreadCounts((current) => ({
        ...current,
        [event.conversationId]: Math.max(0, (current[event.conversationId] || 0) - (event.readCount || 0)),
      }));
    };
    socket.on("message:new", onMessage);
    socket.on("receipt:read", onReceipt);
    return () => {
      socket.off("message:new", onMessage);
      socket.off("receipt:read", onReceipt);
      conversationIds.forEach((conversationId) => socket.emit("conversation:leave", { conversationId }));
    };
  }, [socket, socketStatus, channels, activeChannelId, user?.id]);

  useEffect(() => {
    if (!showJumpLatest && messageAreaRef.current) {
      messageAreaRef.current.scrollTop = messageAreaRef.current.scrollHeight;
    }
  }, [messages, showJumpLatest, activeChannelId]);

  const selectChannel = (channelId) => {
    activeConversationIdRef.current = channelId;
    setActiveChannelId(channelId);
    setMobileMenuOpen(false);
    setSearch("");
    setReplyTarget(null);
    setMessages([]);
    setNextCursor(null);
    setLoadingOlder(false);
  };

  const loadOlderMessages = async () => {
    if (!nextCursor || !activeChannel || loadingOlder) return;
    const view = workspaceSession.current;
    const conversationId = getId(activeChannel);
    const current = () => protectedViewIsCurrent(view) && activeConversationIdRef.current === conversationId;
    setLoadingOlder(true);
    const scrollArea = messageAreaRef.current;
    const previousHeight = scrollArea?.scrollHeight || 0;
    const previousTop = scrollArea?.scrollTop || 0;
    try {
      const data = await request(`/api/channels/${conversationId}/messages?limit=30&before=${encodeURIComponent(nextCursor)}`, { workspaceId: view.workspaceId });
      if (!current()) return;
      setMessages((current) => [...(data.messages || []), ...current]);
      setNextCursor(data.nextCursor || null);
      setUnreadCounts((current) => ({ ...current, [getId(activeChannel)]: data.unreadCount || 0 }));
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        if (current() && scrollArea) scrollArea.scrollTop = previousTop + scrollArea.scrollHeight - previousHeight;
      }));
    } catch (error) {
      if (current()) setNotice(error.message);
    } finally {
      if (current()) setLoadingOlder(false);
    }
  };

  const retryActiveConversation = async () => {
    const conversationId = activeChannelId;
    const view = workspaceSession.current;
    if (!conversationId || !view.workspaceId) return;
    const current = () => protectedViewIsCurrent(view) && activeConversationIdRef.current === conversationId;
    setMessageLoadError("");
    setBusy(true);
    setStartupMessage("Reconnecting to your conversation…");
    const wakeTimer = window.setTimeout(() => {
      if (current()) setStartupMessage("Waking up server (free hosting can take up to 50–60 seconds)…");
    }, 1800);
    try {
      const data = await request(`/api/channels/${conversationId}/messages?limit=30`, { timeoutMs: 70000, workspaceId: view.workspaceId });
      if (!current()) return;
      setMessages(data.messages || []);
      setUnreadCounts((current) => ({ ...current, [conversationId]: data.unreadCount || 0 }));
    } catch (error) {
      if (current()) setMessageLoadError(error.message);
    } finally {
      window.clearTimeout(wakeTimer);
      if (current()) {
        setStartupMessage("");
        setBusy(false);
      }
    }
  };

  const deliverMessage = async (payload, pendingId, view) => {
    const current = () => protectedViewIsCurrent(view) && activeConversationIdRef.current === payload.conversationId;
    const usableSocket = socket?.connected && socketView.current?.view === view && socketView.current?.client === socket;
    try {
      const message = await sendWorkspaceMessage({
        payload, workspaceId: view.workspaceId, request,
        isSameAccount: () => workspaceSession.isSameAccount(view),
        canRetry: () => !revokedWorkspaces.current.has(view.workspaceId),
        sendOverSocket: usableSocket ? (body) => new Promise((resolve, reject) => {
          socket.timeout(8000).emit("message:send", body, (error, response) => {
            if (error) reject(error);
            else if (!response?.ok) reject(Object.assign(new Error(response?.message || "Message could not be sent."), { code: response?.code }));
            else resolve(response);
          });
        }) : null,
      });
      if (current()) setMessages((messages) => {
        const exists = messages.some((item) => getId(item) === getId(message));
        const withoutPending = messages.filter((item) => getId(item) !== pendingId);
        return exists ? withoutPending.map((item) => getId(item) === getId(message) ? { ...item, deliveryState: "sent" } : item)
          : [...withoutPending, { ...message, deliveryState: "sent" }];
      });
      return true;
    } catch (error) {
      if (current()) {
        setMessages((messages) => messages.map((item) => getId(item) === pendingId ? { ...item, deliveryState: "failed" } : item));
        setNotice(error.message || "Message could not be sent.");
      }
      return false;
    }
  };

  const sendMessage = async (event) => {
    event.preventDefault();
    const body = draft.trim();
    if ((!body && pendingUploads.length === 0) || !activeChannel || uploading) return;
    const view = workspaceSession.current;
    if (!view.workspaceId) return;
    const clientMessageId = crypto.randomUUID();
    const pendingId = `pending-${clientMessageId}`;
    const payload = {
      conversationId: getId(activeChannel), body,
      replyToId: replyTarget?._id,
      attachments: pendingUploads.map((file) => file._id),
      clientMessageId,
    };
    setMessages((current) => [...current, {
      _id: pendingId, clientMessageId, channelId: payload.conversationId,
      authorId: getId(user), authorName: user.name, authorInitials: user.initials,
      avatarColor: user.avatarColor, body, attachments: pendingUploads,
      replyToId: payload.replyToId, readBy: [getId(user)],
      createdAt: new Date().toISOString(), deliveryState: "pending",
    }]);
    setDraft("");
    const delivered = await deliverMessage(payload, pendingId, view);
    if (delivered && workspaceSession.isSameAccount(view)) {
      setPendingUploads((uploads) => uploads.filter((upload) => !payload.attachments.includes(upload._id)));
    }
    if (protectedViewIsCurrent(view) && activeConversationIdRef.current === payload.conversationId) {
      if (delivered) setReplyTarget(null);
      else setDraft((draft) => draft || body);
    }
  };

  const retryMessage = async (message) => {
    const pendingId = getId(message);
    setMessages((current) => current.map((item) => getId(item) === pendingId ? { ...item, deliveryState: "pending" } : item));
    await deliverMessage({
      conversationId: String(message.channelId), body: message.body,
      replyToId: message.replyToId, attachments: (message.attachments || []).map((file) => file.uploadId || file._id).filter(Boolean),
      clientMessageId: message.clientMessageId,
    }, pendingId, workspaceSession.current);
  };

  const openDirectMessage = async (person) => {
    const view = workspaceSession.current;
    try {
      const data = await request("/api/conversations", {
        method: "POST",
        workspaceId: view.workspaceId,
        body: JSON.stringify({ type: "dm", memberIds: [getId(person)] }),
      });
      if (!workspaceSession.isCurrent(view)) return;
      await loadWorkspace(getId(data.conversation));
      if (workspaceSession.isCurrent(view)) setPanel(null);
    } catch (error) {
      setNotice(error.message);
    }
  };

  const saveProfileStatus = async () => {
    const view = workspaceSession.current;
    try {
      const data = await request("/api/me", {
        method: "PATCH",
        workspaceId: view.workspaceId || null,
        body: JSON.stringify({ status: profileStatus }),
      });
      if (workspaceSession.isSameAccount(view)) {
        setUser(data.user);
        setNotice("Status updated.");
      }
    } catch (error) {
      setNotice(error.message);
    }
  };

  const notifyTyping = (value) => {
    const view = workspaceSession.current;
    if (!socket?.connected || !activeChannelId || socketView.current?.view !== view) return;
    socket.emit("message:typing", { conversationId: activeChannelId, active: Boolean(value) });
    window.clearTimeout(typingTimer.current);
    if (value) typingTimer.current = window.setTimeout(() => {
      if (workspaceSession.isCurrent(view) && socketView.current?.client === socket && socket.connected) {
        socket.emit("message:typing", { conversationId: activeChannelId, active: false });
      }
    }, 1200);
  };

  const updateMessage = (messageId, path, options = {}) => {
    const view = workspaceSession.current;
    return request(`/api/messages/${messageId}${path}`, { ...options, workspaceId: view.workspaceId })
      .then((data) => {
        if (workspaceSession.isCurrent(view)) setMessages((messages) =>
          messages.map((item) => getId(item) === messageId ? data.message : item));
        return data.message;
      })
      .catch((error) => { if (workspaceSession.isCurrent(view)) setNotice(error.message); });
  };

  const editMessage = (message) => {
    const body = window.prompt("Edit your message", message.body);
    if (body === null || !body.trim()) return;
    void updateMessage(getId(message), "", { method: "PATCH", body: JSON.stringify({ body }) });
  };

  const deleteMessage = (message) => {
    if (!window.confirm("Delete this message?")) return;
    void updateMessage(getId(message), "", { method: "DELETE" });
  };

  const reactToMessage = (message, emoji) => updateMessage(getId(message), "/reactions", {
    method: "POST", body: JSON.stringify({ emoji }),
  });

  const togglePin = (message) => updateMessage(getId(message), "/pin", { method: "PATCH" });

  const jumpToLatest = () => {
    const scrollArea = messageAreaRef.current;
    if (scrollArea) scrollArea.scrollTo({ top: scrollArea.scrollHeight, behavior: "smooth" });
    setShowJumpLatest(false);
  };

  const jumpToUnread = () => {
    const target = document.getElementById(`message-${getId(firstUnreadMessage)}`);
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const uploadAttachment = async (file) => {
    if (!file) return;
    const view = workspaceSession.current;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const data = await request("/api/uploads", { method: "POST", body: formData });
      if (workspaceSession.isSameAccount(view)) setPendingUploads((current) => [...current, data.upload]);
    } catch (error) {
      setNotice(error.message);
    } finally {
      if (workspaceSession.isSameAccount(view)) setUploading(false);
    }
  };

  const removePendingUpload = async (upload) => {
    const view = workspaceSession.current;
    try {
      await request(`/api/uploads/${upload._id}`, { method: "DELETE" });
      if (workspaceSession.isSameAccount(view)) setPendingUploads((current) => current.filter((item) => item._id !== upload._id));
    } catch (error) {
      setNotice(error.message);
    }
  };

  const logout = () => {
    localStorage.removeItem("relay_token");
    localStorage.removeItem("relay_user_id");
    setAccount(null);
    knownConversationIds.current.clear();
    activeConversationIdRef.current = "";
    window.clearTimeout(typingTimer.current);
    setChannels([]);
    setMessages([]);
    setPeople([]);
    setWorkspaces([]);
    setActiveWorkspaceId("");
    setNotifications([]);
    notificationRequest.current = null;
    setUnreadCounts({});
    setActiveChannelId("");
    setDraft("");
    setSearch("");
    setSearchResults(null);
    setReplyTarget(null);
    setNextCursor(null);
    setPendingUploads([]);
    setUploading(false);
    setLoadingOlder(false);
    setTypingUsers([]);
    setSearchBusy(false);
    setBusy(false);
    setPanel(null);
    setSessionError("");
    setStartupError("");
  };

  if (authLoading) return (
    <div className="loading-page" role="status" aria-live="polite">
      <div className="startup-card">
        <span className="startup-spinner" />
        <strong>{startupMessage || "Preparing your workspace…"}</strong>
        <p>Your session will resume as soon as the server responds.</p>
      </div>
    </div>
  );
  if (sessionError) return (
    <div className="loading-page">
      <div className="startup-card startup-error">
        <strong>We couldn’t reconnect to Relay</strong>
        <p>{sessionError}</p>
        <p>Free hosting can take up to 50–60 seconds to wake. Please retry.</p>
        <button className="primary-button" type="button" onClick={() => setSessionAttempt((attempt) => attempt + 1)}>Retry connection</button>
      </div>
    </div>
  );
  const renderedView = workspaceSession.current;
  if (!user) return <AuthScreen onAuthenticated={(nextUser) => { localStorage.setItem("relay_user_id", nextUser.id); setSessionError(""); setAccount(nextUser); }} />;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true" />
          <span>relay</span>
        </div>
        <button
          className="workspace-switcher"
          aria-label={`Workspaces · ${activeWorkspaceName}`}
          type="button"
          onClick={() => setPanel("workspaces")}
        >
          <span className="workspace-avatar">{activeWorkspaceName.slice(0, 1).toUpperCase()}</span>
          <span>{activeWorkspaceName}</span>
          <ChevronDown size={15} />
        </button>
        <div className="topbar-actions">
          <button
            className="icon-button"
            aria-label="Notifications"
            type="button"
            onClick={() => {
              setNotifications([]);
              setPanel("notifications");
              void refreshNotifications();
            }}
          >
            <Bell size={18} />
            {unreadCount > 0 && <span className="notification-dot" />}
          </button>
          <button
            className="profile-chip" aria-label={`Settings · ${user.name}`}
            type="button"
            onClick={() => setPanel("settings")}
          >
            <span
              className="avatar avatar-sm"
              style={{ background: user.avatarColor }}
            >
              {user.initials}
            </span>
            <span>{user.name}</span>
            <ChevronDown size={14} />
          </button>
        </div>
        <button
          className={`mobile-toggle ${mobileMenuOpen ? "drawer-open" : ""}`}
          onClick={() => {
            setMobileMenuOpen((open) => !open);
          }}
          aria-label={mobileMenuOpen ? "Close navigation" : "Open navigation"}
          title={mobileMenuOpen ? "Close navigation" : "Open navigation"}
          type="button"
        >
          {mobileMenuOpen ? <X size={20} /> : <Menu size={20} />}
          <span className="sidebar-toggle-label">
            {mobileMenuOpen ? "Close navigation" : sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          </span>
        </button>
      </header>
      <div
        className={`workspace-layout ${sidebarOpen ? "" : "sidebar-collapsed"}`}
      >
        {!sidebarOpen && <button className="sidebar-reopen icon-button subtle" type="button" onClick={() => setSidebarOpen(true)} aria-label="Open sidebar" title="Open sidebar"><PanelLeftOpen size={18} /></button>}
        <Sidebar mobileMenuOpen={mobileMenuOpen} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} setMobileMenuOpen={setMobileMenuOpen} userId={getId(user)} messages={messages} setPanel={setPanel} channels={channels} activeChannelId={activeChannelId} selectChannel={selectChannel} unreadCounts={unreadCounts} people={people} conversationLabel={conversationLabel} />

        <main className="main-panel">
          <ChatHeader activeChannel={activeChannel} socketStatus={socketStatus} search={search} setSearch={setSearch} setPanel={setPanel} conversationLabel={conversationLabel} />

          {notice && (
            <button
              className="connection-notice"
              type="button"
              onClick={() => setNotice("")}
            >
              {notice}
              <X size={14} />
            </button>
          )}
          {startupError && messages.length > 0 && (
            <div className="workspace-retry-banner" role="alert">
              <span>Some workspace details did not load: {startupError}</span>
              <button type="button" onClick={retryWorkspace}>Retry</button>
            </div>
          )}
          <MessageList workspaceId={activeWorkspaceId} messageAreaRef={messageAreaRef} setShowJumpLatest={setShowJumpLatest} loadOlderMessages={loadOlderMessages} firstUnreadMessage={firstUnreadMessage} jumpToUnread={jumpToUnread} nextCursor={nextCursor} loadingOlder={loadingOlder} busy={busy} startupMessage={startupMessage} startupError={startupError} messageLoadError={messageLoadError} retryWorkspace={retryWorkspace} retryActiveConversation={retryActiveConversation} messages={messages} searchBusy={searchBusy} search={search} visibleMessages={visibleMessages} formatDate={formatDate} formatTime={formatTime} getId={getId} user={user} retryMessage={retryMessage} reactToMessage={reactToMessage} setReplyTarget={setReplyTarget} togglePin={togglePin} editMessage={editMessage} deleteMessage={deleteMessage} activeChannel={activeChannel} typingUsers={typingUsers} showJumpLatest={showJumpLatest} jumpToLatest={jumpToLatest} />
          <MessageComposer replyTarget={replyTarget} setReplyTarget={setReplyTarget} pendingUploads={pendingUploads} removePendingUpload={removePendingUpload} uploadInput={uploadInput} uploading={uploading} uploadAttachment={uploadAttachment} draft={draft} setDraft={setDraft} notifyTyping={notifyTyping} activeChannel={activeChannel} conversationLabel={conversationLabel} sendMessage={sendMessage} socketStatus={socketStatus} />
        </main>
        <aside className="activity-panel">
          <div className="activity-heading">
            <div>
              <p className="eyebrow">Team pulse</p>
              <h2>Good morning, {user.name.split(" ")[0]}</h2>
            </div>
            <div className="pulse-orb">
              <span />
            </div>
          </div>
          <div className="focus-card">
            <div className="focus-card-top">
              <span className="focus-label">TODAY'S FOCUS</span>
              <span className="focus-kicker">LIVE</span>
            </div>
            <h3>Make the complex feel simple.</h3>
            <div className="progress-track">
              <span />
            </div>
            <p>
              Keep your team moving with fewer meetings and clearer context.
            </p>
          </div>
          <div className="activity-block">
            <div className="section-label">
              <span>Team activity</span>
              <button
                className="text-button"
                type="button"
                onClick={() => setPanel("people")}
              >
                View all
              </button>
            </div>
            <div className="activity-list">
              {teammates.length === 0 ? (
                <div className="activity-empty">You’re the first member here. Invite teammates to start collaborating.</div>
              ) : teammates.slice(0, 3).map((person) => (
                <div className="activity-item" key={person.id || person._id}>
                  <span
                    className="activity-avatar"
                    style={{ background: person.avatarColor }}
                  >
                    {person.initials}
                  </span>
                  <p>
                    <strong>{person.name}</strong> is part of your workspace
                    <small>{person.presence === "online" ? (person.status || "Online") : person.lastSeenAt ? `Last seen ${formatDate(person.lastSeenAt)}` : "Offline"}</small>
                  </p>
                </div>
              ))}
            </div>
          </div>
          <div className="people-card">
            <div className="people-top">
              <div>
                <span className="people-count">{teammates.length}</span>
                <p>{teammates.length === 1 ? "teammate in workspace" : "teammates in workspace"}</p>
              </div>
              <div className="avatar-stack">
                {teammates.slice(0, 3).map((person) => (
                  <span
                    key={person.id || person._id}
                    className="avatar-stack-item"
                    style={{ background: person.avatarColor }}
                  >
                    {person.initials}
                  </span>
                ))}
                {teammates.length > 3 && (
                  <span className="avatar-stack-item more">
                    +{teammates.length - 3}
                  </span>
                )}
              </div>
            </div>
            <button
              className="invite-button"
              type="button"
              onClick={() => setPanel("invite")}
            >
              Invite teammates <Plus size={15} />
            </button>
          </div>
        </aside>
      </div>
      {panel === "channel" && (
        <ChannelModal
          onClose={() => setPanel(null)}
          onCreated={async (channel) => {
            if (!workspaceSession.isCurrent(renderedView)) return;
            setPanel(null);
            await loadWorkspace(getId(channel));
          }}
        />
      )}
      {panel === "group" && (
        <GroupModal
          people={people.filter((person) => getId(person) !== getId(user))}
          onClose={() => setPanel(null)}
          onCreated={async (conversation) => {
            if (!workspaceSession.isCurrent(renderedView)) return;
            await loadWorkspace(getId(conversation));
            if (workspaceSession.isCurrent(renderedView)) setPanel(null);
          }}
        />
      )}
      {panel === "members" && activeChannel && (
        <MembersModal
          conversation={activeChannel}
          people={people}
          user={user}
          onClose={() => setPanel(null)}
          onChanged={() => { if (workspaceSession.isCurrent(renderedView)) return loadWorkspace(activeChannelId); }}
        />
      )}
      {panel === "people" && (
        <Modal title="People" onClose={() => setPanel(null)}>
          <div className="people-directory">
            {people.map((person) => (
              <div className="directory-person" key={person.id || person._id}>
                <span
                  className="avatar"
                  style={{ background: person.avatarColor }}
                >
                  {person.initials}
                </span>
                <div>
                  <strong>{person.name} <small className="membership-role">{roleLabels.get(getId(person))}</small></strong>
                  <span>{person.email}</span>
                </div>
                <span className="presence-label">{person.presence === "online" ? (person.status || "Online") : person.lastSeenAt ? `Last seen ${formatDate(person.lastSeenAt)}` : "Offline"}</span>
                {getId(person) !== getId(user) && <button className="secondary-button" type="button" onClick={() => openDirectMessage(person)}>Message</button>}
              </div>
            ))}
          </div>
          <button
            className="primary-button compact"
            type="button"
            onClick={() => setPanel("invite")}
          >
            Invite someone <UserPlus size={16} />
          </button>
          {activeWorkspace && <button className="secondary-button membership-link" onClick={() => setPanel("membership")}>Workspace membership</button>}
        </Modal>
      )}
      {panel === "invite" && <InviteModal key={activeWorkspaceId} workspaceId={activeWorkspaceId} onClose={() => setPanel(null)} onInvited={(data) => { if (!workspaceSession.isCurrent(renderedView)) return; if (data.members) setPeople(data.members.map((member) => member.userId).filter(Boolean).map((person) => ({ ...person, id: getId(person) }))); void loadWorkspace(activeChannelId); }} />}
      {(panel === "membership" || panel === "history") && <MembershipModal
        key={panel === "history" ? "history" : activeWorkspaceId}
        workspace={panel === "membership" ? activeWorkspace : null}
        workspaces={workspaces}
        userId={getId(user)}
        socket={socket}
        onRefresh={() => {
          if (!workspaceSession.isCurrent(renderedView)) return;
          void refreshWorkspaceList(user, renderedView).then((selected) => {
            if (workspaceSession.isCurrent(renderedView) && selected) {
              setPeople(selected.members.map(({ userId }) => userId).filter(Boolean)
                .map((person) => ({ ...person, id: getId(person) })));
            }
          });
          void refreshNotifications(renderedView);
        }}
        onClose={() => setPanel(null)}
      />}
      {panel === "workspaces" && <WorkspaceModal
        ownerNames={ownerNames}
        onMembership={() => setPanel("membership")}
        onHistory={() => setPanel("history")}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        onClose={() => setPanel(null)}
        onJoined={(data) => {
          if (!workspaceSession.isCurrent(renderedView)) return;
          setWorkspaces(data.workspaces || []);
          if (!activeWorkspaceId) selectWorkspace(data.workspace);
          setNotice(`Added ${data.workspace?.name || "workspace"}. Switch to it from this menu.`);
          setPanel(null);
        }}
        onSwitch={(workspace) => { selectWorkspace(workspace); setPanel(null); }}
      />}
      {panel === "notifications" && (
        <Modal title="Notifications" onClose={() => setPanel(null)}>
          <button className="secondary-button membership-link" onClick={() => setPanel("history")}>My membership history</button>
          <div className="notification-list">
            {notifications.length === 0 ? (
              <div className="empty-modal">You're all caught up.</div>
            ) : (
              notifications.map((notification) => (
                <div
                  className={`notification-item ${notification.read ? "" : "unread"}`}
                  key={getId(notification)}
                >
                  <span className="notification-icon">
                    <Bell size={15} />
                  </span>
                  <div>
                    <strong>{notification.title || "Workspace update"}</strong>
                    <p>
                      {notification.body ||
                        "There is new activity in your workspace."}
                    </p>
                    <small>{formatTime(notification.createdAt)}</small>
                  </div>
                </div>
              ))
            )}
          </div>
          {unreadCount > 0 && (
            <button
              className="secondary-button"
              type="button"
              onClick={async () => {
                try {
                  await request("/api/notifications/read-all", { workspaceId: null, method: "PATCH" });
                  if (workspaceSession.isSameAccount(renderedView)) void refreshNotifications(renderedView);
                } catch (error) {
                  if (workspaceSession.isSameAccount(renderedView)) setNotice(error.message);
                }
              }}
            >
              Mark all as read
            </button>
          )}
        </Modal>
      )}
      {(panel === "settings" || panel === "channel-options") && (
        <Modal
          title={
            panel === "settings"
              ? "Workspace settings"
              : `#${activeChannel?.name || "channel"}`
          }
          onClose={() => setPanel(null)}
        >
          {panel === "settings" ? (
            <div className="settings-content">
              <div className="settings-profile">
                <span
                  className="avatar avatar-large"
                  style={{ background: user.avatarColor }}
                >
                  {user.initials}
                </span>
                <div>
                  <strong>{user.name}</strong>
                  <span>{user.email}</span>
                </div>
              </div>
              <label className="settings-status">
                Status message
                <input value={profileStatus} onChange={(event) => setProfileStatus(event.target.value)} maxLength={120} />
              </label>
              <button className="secondary-button" type="button" onClick={saveProfileStatus}>Save status</button>
              <div className="settings-row">
                <span>Workspace</span>
                <strong>{activeWorkspaceName}</strong>
              </div>
              {activeWorkspace && <>
                <div className="settings-row">
                  <span>Owner</span>
                  <strong>{ownerNames || "Unavailable"}</strong>
                </div>
                <button className="secondary-button" onClick={() => setPanel("membership")}>Workspace membership</button>
              </>}
              <div className="settings-row">
                <span>Updates</span>
                <strong>Live refresh enabled</strong>
              </div>
              <button className="logout-button" type="button" onClick={logout}>
                <LogOut size={16} /> Sign out
              </button>
            </div>
          ) : (
            <div className="settings-content">
              <p className="eyebrow">{activeChannel?.type === "channel" ? "Channel purpose" : "Conversation details"}</p>
              <p className="modal-copy channel-description-detail">
                {activeChannel?.description || "No description has been added yet."}
              </p>
              {activeChannel?.type === "group" && (
                <button className="secondary-button" type="button" onClick={() => setPanel("members")}>
                  Manage group members
                </button>
              )}
              <button
                className="secondary-button"
                type="button"
                onClick={() => {
                  setSearch("");
                  setPanel(null);
                }}
              >
                Clear search
              </button>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

export default App;

