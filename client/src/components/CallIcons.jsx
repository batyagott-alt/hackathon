export function HangUpIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 6.5C7.7 6.5 3.7 8.1 1 11a1.9 1.9 0 0 0 0 2.6l2.4 2.5a1.8 1.8 0 0 0 2.4.2l2.3-1.7c.5-.4.8-1 .7-1.6l-.2-2a13 13 0 0 1 6.8 0l-.2 2c-.1.6.2 1.2.7 1.6l2.3 1.7a1.8 1.8 0 0 0 2.4-.2l2.4-2.5a1.9 1.9 0 0 0 0-2.6C20.3 8.1 16.3 6.5 12 6.5Z" />
    </svg>
  );
}

export function CallAvatar({ active, dispatcher }) {
  return (
    <span className="call-identity">
      <span className="call-avatar" data-active={active} aria-hidden="true">
        <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
          <circle cx="24" cy="19" r="8" />
          <path d="M9 40c2-13 28-13 30 0" />
          {dispatcher && <path d="M10 23v-5a14 14 0 0 1 28 0v5q0 5-10 5M10 18v6m28-6v6" strokeWidth="3" />}
        </svg>
      </span>
      {dispatcher ? "Dispatcher" : "Citizen"}
    </span>
  );
}
