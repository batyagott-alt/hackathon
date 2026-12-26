import PulseLine from "./components/PulseLine.jsx";
import CitizenPage from "./pages/CitizenPage.jsx";
import { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import CitizenCallScreen from "./components/CitizenCallScreen.jsx";
import CallTranscriptPanels from "./components/CallTranscriptPanels.jsx";
import DispatcherVisualPanel from "./components/DispatcherVisualPanel.jsx";
import DispatcherCallScreen from "./components/DispatcherCallScreen.jsx";
import VoiceCall from "./components/VoiceCall.jsx";
import "./App.css";

const SERVER_URL = import.meta.env.VITE_SERVER_URL || "http://localhost:3000";

function getJoinInfo() {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get("sessionId");
  const role = params.get("role");
  const token = params.get("token");

  return sessionId && role && token ? { sessionId, role, token } : null;
}

function App() {
  const joinInfo = getJoinInfo();
  const socketRef = useRef(null);
  const [connectionInfo, setConnectionInfo] = useState(joinInfo);
  const [room, setRoom] = useState(null);
  const [socket, setSocket] = useState(null);
  const [status, setStatus] = useState(joinInfo ? "Connecting..." : "Ready");
  const [error, setError] = useState("");
  const [isEnding, setIsEnding] = useState(false);

  useEffect(() => {
    if (!connectionInfo) {
      return undefined;
    }

    const socket = io(SERVER_URL, { autoConnect: false });
    socketRef.current = socket;

    socket.on("connect", () => {
      setStatus("Connected");
      socket.emit("room:join", connectionInfo, (response) => {
        if (!response.ok) {
          setStatus("Join failed");
          setError(response.error.message);
          return;
        }
        setRoom(response.room);
        setSocket(socket);
        setError("");
      });
    });

    socket.on("room:updated", (updatedRoom) => {
      setRoom(updatedRoom);
      setStatus(updatedRoom.status === "ended" ? "Call ended" : "Connected");
      if (updatedRoom.status === "ended") {
        setIsEnding(false);
      }
    });

    socket.on("disconnect", () => {
      setStatus("Disconnected");
      setIsEnding(false);
    });

    socket.on("connect_error", () => {
      setStatus("Connection failed");
      setError("Could not connect to the server. Check that the server is running.");
    });

    socket.connect();

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [connectionInfo]);

  async function createRoom() {
    setError("");
    setStatus("Creating room...");

    try {
      const response = await fetch(`${SERVER_URL}/api/rooms`, { method: "POST" });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Failed to create room");
      }

      setRoom(data.room);
      setStatus("Connecting...");
      setConnectionInfo({
        sessionId: data.sessionId,
        role: "dispatcher",
        token: data.dispatcherToken
      });
      setJoinUrl(data.citizenJoinUrl);
    } catch (requestError) {
      setStatus("Ready");
      setError(requestError.message);
    }
  }

  const [joinUrl, setJoinUrl] = useState("");

  function endCall() {
    const socket = socketRef.current;
    if (!socket) {
      return;
    }

    setIsEnding(true);
    setError("");
    setStatus("Ending call...");
    socket.emit("room:end", (response) => {
      if (!response.ok) {
        setError(response.error.message);
        setIsEnding(false);
        return;
      }
      setRoom(response.room);
      setStatus("Call ended");
      setIsEnding(false);
      if (response.completion === "incomplete") {
        setError("The call ended before every audio stream was confirmed.");
      }
    });
  }

  return (
    connectionInfo?.role === "citizen" ? (
      <CitizenCallScreen
        socket={socket}
        room={room}
        status={status}
        error={error}
        isEnding={isEnding}
        onEndCall={endCall}
      />
    ) : connectionInfo?.role === "dispatcher" && room ? (
      <DispatcherCallScreen
        socket={socket}
        room={room}
        status={status}
        error={error}
        isEnding={isEnding}
        joinUrl={joinUrl}
        onEndCall={endCall}
      />
    ) : <main className={`app-shell${connectionInfo ? "" : " app-shell--landing"}`}>
      {!connectionInfo ? (
        <header className="app-header app-header--landing">
          <div className="landing-brand" aria-label="LiveAid" dir="ltr">
            <span className="landing-brand__icon" aria-hidden="true">
              <svg viewBox="0 0 32 32" fill="none">
                <path
                  d="M3.5 16h6l3.2-7.5 5.2 15 3.2-7.5h7.4"
                  stroke="currentColor"
                  strokeWidth="1.45"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span>liveAid.</span>
          </div>
          <h1>Dispatcher workspace</h1>
        </header>
      ) : (
        <header className="app-header">
          <span className="brand-mark" aria-hidden="true">L</span>
          <div>
            <p className="eyebrow">LIVEAID</p>
            <h1>Call management</h1>
          </div>
        </header>
      )}

      {!connectionInfo ? (
        <section className="landing-intro">
          <div>
            <p className="eyebrow">01 / NEW SESSION</p>
            <h2>Start a new call</h2>
            <p className="landing-description">Create a private link to connect with a caller.</p>
          </div>
          <button
            className="primary-button landing-create-button"
            onClick={createRoom}
            disabled={status === "Creating room..."}
          >
            {status === "Creating room..." ? "Creating..." : "Create call"}
            <span aria-hidden="true">&rarr;</span>
          </button>
          {status !== "Ready" && (
            <p className="status-line">Status: <strong>{status}</strong></p>
          )}
          {error && <p className="error-message" role="alert">{error}</p>}
          <PulseLine />
        </section>
      ) : (
        <section className="panel room-panel">
          <div className="room-heading">
            <div>
              <p className="eyebrow">{connectionInfo.role.toUpperCase()} ROOM</p>
              <h2>{room ? room.status === "ended" ? "Call ended" : "Call room" : "Joining call..."}</h2>
            </div>
            <span className={`status-badge ${room?.status || "waiting"}`}>
              {room?.status || status}
            </span>
          </div>

          {room && (
            <>
              <p className="session-id">Session ID <code>{room.sessionId}</code></p>
              <div className="participants">
                {["dispatcher", "citizen"].map((role) => (
                  <div className="participant-row" key={role}>
                    <span>{role === "dispatcher" ? "Dispatcher" : "Citizen"}</span>
                    <strong className={`participant-status ${room.participants[role].status}`}>
                      {room.participants[role].status}
                    </strong>
                  </div>
                ))}
              </div>
            </>
          )}

          {connectionInfo.role === "dispatcher" && joinUrl && (
            <div className="join-link">
              <label htmlFor="citizen-link">Citizen join link</label>
              <input id="citizen-link" readOnly value={joinUrl} onFocus={(event) => event.target.select()} />
              <p>Share this link with the citizen. It grants access to this room.</p>
            </div>
          )}

          {connectionInfo.role !== "citizen" && connectionInfo.role !== "dispatcher" && (
            <p className="error-message" role="alert">Invalid role in the join link.</p>
          )}
          {socket && room && room.status !== "ended" && (
            <VoiceCall
              socket={socket}
              sessionId={room.sessionId}
              role={connectionInfo.role}
              roomStatus={room.status}
            />
          )}
          {socket && room && room.status !== "ended" &&
            connectionInfo.role === "dispatcher" && (
              <DispatcherVisualPanel
                key={`${room.sessionId}:${socket.id || "socket"}`}
                socket={socket}
                sessionId={room.sessionId}
                roomStatus={room.status}
              />
            )}
          {socket && room && room.status !== "ended" &&
            connectionInfo.role === "dispatcher" && (
              <CallTranscriptPanels
                key={`${room.sessionId}:${connectionInfo.role}`}
                socket={socket}
                sessionId={room.sessionId}
                speaker={connectionInfo.role}
              />
            )}
          {room?.status !== "ended" && room && (
            <button className="end-button" onClick={endCall} disabled={!socket || isEnding}>
              {isEnding ? "Ending call..." : "End call"}
            </button>
          )}
          <p className="status-line">Connection: <strong>{status}</strong></p>
          {error && <p className="error-message" role="alert">{error}</p>}
        </section>
      )}
      {connectionInfo && (
        <footer>Calls are held in server memory and are cleared when the server restarts.</footer>
      )}
    </main>
  );
}

function Root() {
  if (window.location.pathname === "/visual-demo") {
    return <CitizenPage />;
  }

  return <App />;
}

export default Root;