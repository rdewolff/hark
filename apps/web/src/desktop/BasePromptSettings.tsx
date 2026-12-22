import { BASE_PROMPT_LIMIT, type BasePrompt, HarkError } from "@hark/core";
import { useCallback, useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { ErrorLine, Muted, Section, Spinner, useAction } from "./ui";
import type { AdminState } from "./useAdmin";

export function BasePromptSettings({ admin }: { admin: AdminState }) {
  const [saved, setSaved] = useState<BasePrompt | null>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const { busy, error, run, setError } = useAction();
  const load = useCallback(
    () =>
      run("load", async () => {
        const prompt = await admin.api.basePrompt();
        setSaved(prompt);
        setDraft(prompt.base);
        setNotice("");
      }),
    [admin.api, run],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const save = (prompt: string | null) =>
    run("save", async () => {
      setNotice("");
      if (!saved) return;
      const current = await admin.api.saveBasePrompt(prompt ?? "", saved.revision);
      setSaved(current);
      setDraft(current.base);
      setNotice(prompt ? "Prompt saved." : "Default prompt restored.");
    });

  return (
    <Section title="Base prompt">
      <Muted>
        Add instructions for how Hark should respond, such as which language to use. They apply to
        new calls and voice messages alongside Hark’s built-in instructions.
      </Muted>
      {saved === null ? (
        error ? (
          <Button className="mt-3" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground" role="status">
            Loading prompt…
          </p>
        )
      ) : (
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && draft.trim() !== saved.base.trim()) void save(draft.trim() || null);
          }}
        >
          <textarea
            aria-label="Base prompt"
            placeholder="For example: Answer in French and keep replies brief."
            rows={6}
            maxLength={BASE_PROMPT_LIMIT}
            value={draft}
            disabled={busy !== null}
            onChange={(event) => {
              setDraft(event.target.value);
              setNotice("");
              setError(null);
            }}
            className="block min-h-32 w-full resize-y rounded-lg border border-input bg-card px-3 py-2.5 text-sm disabled:opacity-70"
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={busy !== null || draft.trim() === saved.base.trim()}>
              <Spinner show={busy === "save"} />
              Save prompt
            </Button>
            <Button
              variant="ghost-muted"
              disabled={busy !== null || (!saved.base && !draft)}
              onClick={() => void save(null)}
            >
              Reset to default
            </Button>
          </div>
          {notice && (
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              {notice}
            </p>
          )}
        </form>
      )}
      {error instanceof HarkError && error.status === 409 ? (
        <div role="alert" className="mt-2 text-sm">
          The prompt changed elsewhere. Copy your edits before reloading.
          <Button variant="outline" className="ml-2" onClick={() => void load()}>
            Reload prompt
          </Button>
        </div>
      ) : (
        <ErrorLine error={error} />
      )}
    </Section>
  );
}
