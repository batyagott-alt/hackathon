import { useEffect, useState } from "react";

const names = new Intl.DisplayNames(["en"], { type: "language" });

export default function LanguageProfilePanel({
  socket,
  speaker,
  profile,
  languageState,
  languageOptions,
  onProfileChange,
  onOverride
}) {
  const [settings, setSettings] = useState(null);
  const [activeHints, setActiveHints] = useState(null);
  useEffect(() => {
    if (!socket) return;
    let mounted = true;
    const reset = () => { setSettings(null); setActiveHints(null); };
    const load = () => {
      const id = socket.id;
      socket.emit("transcription:settings", (data) => {
        if (mounted && socket.id === id) setSettings(data);
      });
    };
    const connection = (data) => setActiveHints(data.hints ?? null);
    const clearHints = () => setActiveHints(null);
    socket.on("connect", load);
    socket.on("disconnect", reset);
    socket.on("transcription:connection", connection);
    socket.on("audio:stopped", clearHints);
    if (socket.connected) load();
    return () => {
      mounted = false;
      socket.off("connect", load);
      socket.off("disconnect", reset);
      socket.off("transcription:connection", connection);
      socket.off("audio:stopped", clearHints);
    };
  }, [socket]);
  const fixed = settings && settings.language !== "multi";
  const canEditHints = !fixed && settings?.hintsEnabled && settings.codes?.length > 0;
  const supported =
    profile.supportedLanguages.join(", ");

  const transcriptionLanguages =
    (profile.transcriptionLanguages || []).join(", ");

  function updateProfile(event) {
    event.preventDefault();

    const formData = new FormData(
      event.currentTarget
    );

    const primaryLanguage = String(
      formData.get("primaryLanguage") || "en"
    );

    const supportedLanguages = String(
      formData.get("supportedLanguages") || ""
    )
      .split(",")
      .map((language) =>
        language.trim().toLowerCase()
      )
      .filter(Boolean);

    const transcriptionLanguages = canEditHints
      ? formData.getAll("transcriptionLanguages")
      : profile.transcriptionLanguages || [];

    onProfileChange({
      primaryLanguage,
      supportedLanguages,
      transcriptionLanguages
    });
  }

  return (
    <section
      className="panel language-panel"
      aria-labelledby="language-heading"
    >
      <div className="panel-heading">
        <div>
          <p className="eyebrow">
            Language management
          </p>

          <h2 id="language-heading">
            Live language profile
          </h2>
        </div>

        <span className="role-pill">
          {speaker === "dispatcher"
            ? "Dispatcher"
            : "Citizen"}
        </span>
      </div>

      {fixed && speaker === "dispatcher" && (
        <p className="error-message" role="alert">
          <strong>Warning: transcription is fixed to {settings.language} for both speakers.</strong>{" "}
          Automatic detection is off. Speech in other languages may be transcribed incorrectly.
        </p>
      )}
      {speaker === "dispatcher" && <p className="muted-copy" role="status">
        {!settings ? "Checking transcription settings…" : fixed ? "Language hints are off in fixed mode."
          : !settings.hintsEnabled ? "Automatic detection. The server has language hints turned off."
          : activeHints?.length ? `Active speech hints: ${activeHints.join(", ")}. Changes apply to the next stream.`
          : activeHints ? "Automatic detection without hints. Changes apply to the next stream."
          : "Hints enabled. The next stream uses the selected languages, or automatic detection if empty."}
      </p>}
      {speaker === "dispatcher" ? (
        <form
          className="profile-form"
          key={`${profile.primaryLanguage}:${supported}:${transcriptionLanguages}`}
          onSubmit={updateProfile}
        >
          <label>
            Primary language

            <select
              name="primaryLanguage"
              defaultValue={profile.primaryLanguage}
            >
              {languageOptions.map((language) => (
                <option
                  key={language}
                  value={language}
                >
                  {language.toUpperCase()}
                </option>
              ))}
            </select>
          </label>

          <label>
            Languages understood

            <input
              name="supportedLanguages"
              defaultValue={supported}
              placeholder="en, he, fr"
            />
          </label>

          <label>
            Spoken languages for transcription

            <select multiple size={4} style={{ height: "6rem" }}
              name="transcriptionLanguages"
              key={settings?.codes?.length || 0}
              disabled={!canEditHints}
              defaultValue={profile.transcriptionLanguages || []}
            >
              {settings?.codes?.map(code => (
                <option key={code} value={code}>{names.of(code)} ({code})</option>
              ))}
            </select>

            {canEditHints && <small>
              Ctrl or ⌘ to select or clear languages. Leave empty for automatic detection.
            </small>}
          </label>

          <button
            className="button button-secondary"
            type="submit"
          >
            Update profile
          </button>
        </form>
      ) : (
        <p className="muted-copy">
          {fixed ? "Automatic language detection is off." : "Citizen language is detected automatically."}
        </p>
      )}

      <div className="language-states">
        {["dispatcher", "citizen"].map((role) => {
          const state = languageState?.[role];

          return (
            <div
              className="language-state"
              key={role}
            >
              <span>
                {role === "dispatcher"
                  ? "Dispatcher"
                  : "Citizen"}
              </span>

              <strong>
                {state?.currentUtteranceLanguage ||
                  "Detecting"}
              </strong>

              <small>
                Stabilized:{" "}
                {state?.stabilizedCommunicationLanguage ||
                  "Not established"}
              </small>
            </div>
          );
        })}
      </div>

      {speaker === "dispatcher" &&
        ["dispatcher", "citizen"].map((role) => (
          <label
            className="override-control"
            key={role}
          >
            Override {role} language

            <select
              value={
                languageState?.[role]?.manualOverride ||
                ""
              }
              onChange={(event) =>
                onOverride(role, event.target.value)
              }
            >
              <option value="">
                Use automatic detection
              </option>

              {languageOptions.map((language) => (
                <option
                  key={language}
                  value={language}
                >
                  {language.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
        ))}
    </section>
  );
}
