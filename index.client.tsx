import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { z } from "zod";
import { ImScreen } from "./client/screen.tsx";
import { handoffRpc } from "./shared/contracts.ts";
import { parseSlackHandoffArgs } from "./shared/handoff.ts";

const slackHandoffTimelineSchema = z.object({
  connectionName: z.string(),
  threadId: z.string(),
  reused: z.boolean(),
  watchingActiveTurn: z.boolean(),
});

function ImItem(props: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="MessagesSquare"
      label="IM"
      active={props.currentScreen?.screenId === "im"}
      onPress={() => props.openScreen({ screenId: "im" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addScreen({
      id: "im",
      title: "IM",
      Component: (props) => <ImScreen {...props} client={client} />,
    }),
    client.addSidebarHeaderItem({ id: "im", title: "IM", Component: ImItem }),
    client.addCommandCenterItem({
      id: "im",
      title: "IM 机器人",
      icon: "MessagesSquare",
      context: "global",
      keywords: ["im", "bot", "telegram", "feishu", "wechat", "dingtalk", "slack", "discord", "whatsapp", "matrix"],
      onSelect: (context) => context.openScreen({ screenId: "im" }),
    }),
    client.addTimelineRenderer({
      kind: "slack-handoff",
      version: 1,
      schema: slackHandoffTimelineSchema,
      Component: ({ theme, item }) => {
        const data = item.data;
        const heading = data.reused
          ? `🔗 已复用 Slack thread（${data.connectionName}）`
          : `🔗 已转由 Slack（${data.connectionName}）接管`;
        const sub = data.watchingActiveTurn
          ? `thread ${data.threadId} · 当前回合完成后将发送至 Slack`
          : `thread ${data.threadId} · 之后可在 Slack thread 中继续对话`;
        return (
          <View
            style={{
              paddingVertical: 8,
              paddingHorizontal: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{heading}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{sub}</Text>
          </View>
        );
      },
    }),
    client.addSlashCommand({
      name: "slack",
      description: "将当前 Paseo 对话移交 Slack thread 接管",
      argumentHint: "[new] [连接名]",
      context: "agent",
      onSubmit: async (context) => {
        const parsed = parseSlackHandoffArgs(context.args);
        const result = await context.rpc(handoffRpc, {
          agentId: context.agent.id,
          forceNew: parsed.forceNew,
          ...(parsed.connectionQuery ? { connectionQuery: parsed.connectionQuery } : {}),
        });
        await context.paseo.agents
          .ref(context.agent.id)
          .timeline.append({
            type: "plugin",
            id: `slack-handoff-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            kind: "slack-handoff",
            version: 1,
            data: {
              connectionName: result.connectionName,
              threadId: result.threadId,
              reused: result.reused,
              watchingActiveTurn: result.watchingActiveTurn,
            },
          })
          .catch(() => {});
      },
    }),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}
