import { BASE_PROMPT_LIMIT, type BasePrompt, type HarkApi, HarkError } from "@hark/core";
import { useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, ScrollView, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Button, T } from "./components/ui";
import { FONT, useTheme } from "./theme";

export function BasePromptEditor({
  api,
  close,
  saved,
}: {
  api: HarkApi;
  close: () => void;
  saved: () => void;
}) {
  const theme = useTheme();
  const [current, setCurrent] = useState<BasePrompt | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [conflict, setConflict] = useState(false);
  const dirty = current !== null && draft.trim() !== current.base.trim();

  useEffect(() => {
    let active = true;
    setError("");
    api
      .basePrompt()
      .then((prompt) => {
        if (!active) return;
        setCurrent(prompt);
        setDraft(prompt.base);
        setConflict(false);
      })
      .catch((e) => {
        if (active)
          setError(
            e instanceof HarkError && e.status === 404
              ? "Update Hark on your computer to edit this prompt."
              : "Couldn’t load your prompt. Check your connection.",
          );
      });
    return () => {
      active = false;
    };
  }, [api, retry]);

  const save = async () => {
    if (!current || saving || !dirty || conflict) return;
    setSaving(true);
    setError("");
    try {
      await api.saveBasePrompt(draft.trim(), current.revision);
      saved();
    } catch (e) {
      if (e instanceof HarkError && e.status === 409) {
        setConflict(true);
        setError("The prompt changed elsewhere. Copy your edits before reloading.");
      } else setError("Couldn’t save. Your edits are still here. Try again.");
      setSaving(false);
    }
  };

  const discard = (action: () => void) => {
    if (!dirty) return action();
    Alert.alert("Discard your edits?", "Your unsaved changes will be lost.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: action },
    ]);
  };
  return (
    <SafeAreaView accessibilityViewIsModal style={{ flex: 1, backgroundColor: theme.screen }}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            borderBottomWidth: 1,
            borderBottomColor: theme.border,
          }}
        >
          <Button
            accessibilityRole="button"
            variant="ghost"
            disabled={saving}
            onPress={() => discard(close)}
          >
            <T tone="primary">{dirty ? "Cancel" : "Back"}</T>
          </Button>
          <T weight="semibold" accessibilityRole="header" size={17}>
            Base prompt
          </T>
          <Button
            accessibilityRole="button"
            variant="ghost"
            busy={saving}
            disabled={!dirty || conflict || draft.trim().length > BASE_PROMPT_LIMIT}
            onPress={() => void save()}
          >
            <T tone="primary" weight="semibold">
              Save
            </T>
          </Button>
        </View>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            width: "100%",
            maxWidth: 550,
            alignSelf: "center",
            padding: 16,
            gap: 12,
          }}
        >
          <T tone="muted">
            Choose how Hark replies on all paired devices. Changes apply to new calls and voice
            messages.
          </T>
          {current ? (
            <>
              <TextInput
                multiline
                textAlignVertical="top"
                accessibilityLabel="Base prompt"
                editable={!saving}
                style={{
                  backgroundColor: theme.input,
                  color: theme.foreground,
                  fontFamily: FONT.regular,
                  fontSize: 16,
                  lineHeight: 23,
                  padding: 14,
                  height: 190,
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: theme.inputBorder,
                }}
                placeholder="Reply in French. Start with the result and keep it brief."
                placeholderTextColor={theme.muted}
                value={draft}
                onChangeText={setDraft}
              />
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Button
                  variant="ghost"
                  accessibilityRole="button"
                  disabled={saving || !draft}
                  onPress={() => setDraft("")}
                >
                  <T tone="primary">Reset to default</T>
                </Button>
                <T size={13} tone={draft.trim().length > BASE_PROMPT_LIMIT ? "danger" : "muted"}>
                  {draft.trim().length} / {BASE_PROMPT_LIMIT}
                </T>
              </View>
              {!draft.trim() && (
                <T tone="muted" size={13}>
                  {dirty
                    ? "Save to restore Hark’s default instructions."
                    : "Using Hark’s default instructions."}
                </T>
              )}
            </>
          ) : (
            !error && <T tone="muted">Loading prompt…</T>
          )}
          {!!error && (
            <T accessibilityRole="alert" tone="danger">
              {error}
            </T>
          )}
          {!!error && (!current || conflict) && (
            <Button
              variant="outline"
              accessibilityRole="button"
              onPress={() => discard(() => setRetry((n) => n + 1))}
            >
              <T>{conflict ? "Reload prompt" : "Try again"}</T>
            </Button>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
