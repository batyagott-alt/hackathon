export default function LanguageProfilePanel({
  speaker,
  profile,
  languageState,
  languageOptions,
  onProfileChange,
  onOverride
}) {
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

    const transcriptionLanguages = String(
      formData.get("transcriptionLanguages") || ""
    )
      .split(",")
      .map((language) =>
        language.trim().toLowerCase()
      )
      .filter(Boolean);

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

            <input
              name="transcriptionLanguages"
              defaultValue={transcriptionLanguages}
              placeholder="en, he"
            />

            <small>
              Enter language codes separated by
              commas. Leave empty for automatic
              detection.
            </small>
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
          Citizen language is detected automatically.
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