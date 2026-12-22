import {
  IconArrowUp,
  IconMicrophone,
  IconMicrophoneOff,
  IconPhoneOff,
} from "@tabler/icons-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { FONT, useTheme } from "../theme";
import { Button } from "./ui";

export function CallBar({
  muted,
  ending,
  inside,
  onMute,
  onHangUp,
  onSend,
}: {
  muted: boolean;
  ending: boolean;
  /** The call is inside a thread: what is typed is for it. */
  inside: boolean;
  onMute: () => void;
  onHangUp: () => void;
  onSend: (text: string) => void;
}) {
  const theme = useTheme();
  const [text, setText] = useState("");
  const send = () => {
    if (!text.trim()) return;
    onSend(text);
    setText("");
  };
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: theme.border,
        backgroundColor: theme.screen,
      }}
    >
      <Button
        variant="outline"
        round
        size={52}
        accessibilityRole="button"
        onPress={onMute}
        disabled={ending}
        accessibilityLabel={muted ? "Unmute microphone" : "Mute microphone"}
        accessibilityState={{ selected: muted, disabled: ending }}
      >
        {muted ? (
          <IconMicrophoneOff size={24} color={theme.dangerForeground} />
        ) : (
          <IconMicrophone size={24} color={theme.foreground} />
        )}
      </Button>
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          height: 46,
          borderRadius: 23,
          borderWidth: 1,
          borderColor: theme.inputBorder,
          backgroundColor: theme.input,
          paddingLeft: 16,
          paddingRight: 5,
        }}
      >
        <TextInput
          value={text}
          onChangeText={setText}
          onSubmitEditing={send}
          placeholder={inside ? "Message this thread…" : "Type instead of talking…"}
          placeholderTextColor={theme.muted}
          returnKeyType="send"
          accessibilityLabel="Message"
          style={{ flex: 1, fontFamily: FONT.regular, fontSize: 16, color: theme.foreground }}
        />
        <Button round size={36} onPress={send} disabled={!text.trim()} accessibilityLabel="Send">
          <IconArrowUp size={18} color="#fff" />
        </Button>
      </View>
      <Button
        variant="destructive"
        round
        size={52}
        accessibilityRole="button"
        onPress={onHangUp}
        busy={ending}
        accessibilityState={{ busy: ending, disabled: ending }}
        accessibilityLabel="Hang up"
      >
        <IconPhoneOff size={24} color="#fff" />
      </Button>
    </View>
  );
}
