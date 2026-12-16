import React from "react";
import {
  AbsoluteFill,
  Img,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

const C = {
  bg: "#070b09",
  panel: "#0f1713",
  line: "#1e2d25",
  text: "#eef5ef",
  muted: "#9bb0a3",
  accent: "#4ade80",
  dim: "#6b8376",
};

type Scene = {
  image?: string;
  eyebrow: string;
  title: string;
  body: string;
  seconds: number;
};

const SCENES: Scene[] = [
  {
    image: "scenes/home.png",
    eyebrow: "HOME",
    title: "Standard and Frontier are your two model tiers.",
    body: "Phantom picks one per request. Above: glm-5.4 handles routine work on Z.AI; Claude Sonnet 5.5 handles hard tasks through Vercel AI Gateway. The figures are the last 24 hours from the local request log: 5 requests, 140.6K tokens, 40% on Frontier, 1.2 s median.",
    seconds: 7,
  },
  {
    image: "scenes/accounts.png",
    eyebrow: "ACCOUNTS",
    title: "“key found” means Phantom can see that key — from an env var here.",
    body: "It is not a Phantom login. ChatGPT and Phantom AI say “not signed in” because we are not using them in this setup; that is fine. Connect whatever you actually use: your own keys, a ChatGPT plan, or Phantom AI for free models.",
    seconds: 7,
  },
  {
    image: "scenes/routing.png",
    eyebrow: "ROUTING",
    title: "These rows are the two tiers, plus sensitivity.",
    body: "Standard and Frontier each pick one account + model. Save writes local.json; nothing changes until you save. “Improve AI model” is opt-in trace sharing and needs phantom login; leave it off unless you want to help train routing.",
    seconds: 7,
  },
  {
    image: "scenes/agents.png",
    eyebrow: "AGENTS",
    title: "“routes here” means Phantom runs on this computer.",
    body: "Phantom starts the agent itself — phantom pi, phantom opencode, phantom claude or phantom codex — and points it at the local relay. Your agent's own config files are left alone.",
    seconds: 6,
  },
  {
    image: "scenes/usage.png",
    eyebrow: "USAGE",
    title: "What happened, by tier, model and reason.",
    body: "Median is the middle request; 95th percentile is the slow tail; first byte is time to the first streamed token. Reasons: router:auto means Phantom picked the tier, router:dimensions means task signals moved it, router:override is a manual pin.",
    seconds: 7,
  },
  {
    image: "scenes/report.png",
    eyebrow: "REPORT",
    title: "The same numbers from the shell.",
    body: "phantom report --since 1d --table works without opening the workspace, so scripts and CI can see routing cost and latency.",
    seconds: 6,
  },
  {
    image: "scenes/status.png",
    eyebrow: "STATUS",
    title: "Check that Phantom AI is reachable.",
    body: "phantom status prints the live commit and exits non-zero when the service is down. Local-routed requests keep going to your own accounts even if Phantom AI is down.",
    seconds: 5,
  },
];

const introFrames = 120;
const outroFrames = 130;
const fpsFor = 30;
const sceneFrames = SCENES.map((s) => Math.round(s.seconds * fpsFor));
const outroStart = introFrames + sceneFrames.reduce((a, b) => a + b, 0);

const fade = (frame: number, total: number, inFrames = 14, outFrames = 10) => {
  const a = interpolate(frame, [0, inFrames], [0, 1], { extrapolateRight: "clamp" });
  const b = interpolate(frame, [total - outFrames, total], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return Math.min(a, b);
};

const Progress: React.FC<{ active: number }> = ({ active }) => {
  const count = SCENES.length + 2;
  return (
    <div style={{ display: "flex", gap: 10 }}>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          style={{
            width: i === active ? 42 : 12,
            height: 12,
            borderRadius: 6,
            background: i === active ? C.accent : C.line,
            transition: "none",
          }}
        />
      ))}
    </div>
  );
};

const Chrome: React.FC<{ active: number; children: React.ReactNode }> = ({ active, children }) => (
  <AbsoluteFill style={{ background: C.bg, color: C.text, fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' }}>
    <div style={{ position: "absolute", inset: 0, background: "radial-gradient(circle at 50% 0%, #12251b 0%, #070b09 60%)" }} />
    <div style={{ position: "absolute", top: 34, left: 56, right: 56, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 24, fontWeight: 700, letterSpacing: -0.5 }}>
        <span style={{ color: C.accent }}>▸</span> phantom
      </div>
      <Progress active={active} />
    </div>
    {children}
  </AbsoluteFill>
);

const Intro: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame, fps, config: { damping: 18 } });
  return (
    <Chrome active={0}>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", textAlign: "center", padding: 80 }}>
        <div style={{ fontSize: 22, letterSpacing: 4, color: C.accent, fontWeight: 700, marginBottom: 24 }}>PHANTOM CLI</div>
        <div style={{ fontSize: 82, fontWeight: 800, letterSpacing: -3, lineHeight: 1.02, transform: `translateY(${(1 - pop) * 26}px)`, opacity: pop }}>
          Route your agents.<br />Pick the right tier.
        </div>
        <div style={{ marginTop: 34, fontSize: 26, color: C.muted, maxWidth: 1050, lineHeight: 1.4, opacity: interpolate(frame, [18, 40], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) }}>
          A quick tour of <span style={{ color: C.text, fontWeight: 600 }}>phantom settings</span>: what each screen means and what to do next.
        </div>
        <div style={{ marginTop: 44, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 24, color: C.text, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 14, padding: "16px 26px" }}>
          <span style={{ color: C.accent }}>$</span> phantom settings
        </div>
      </AbsoluteFill>
    </Chrome>
  );
};

const SceneView: React.FC<{ scene: Scene; index: number; total: number }> = ({ scene, index, total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const opacity = fade(frame, total);
  const enter = spring({ frame, fps, config: { damping: 20, mass: 0.7 } });
  const imgScale = interpolate(frame, [0, total], [1, 1.035]);
  const bodyOpacity = interpolate(frame, [16, 34], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return (
    <Chrome active={index + 1}>
      <AbsoluteFill style={{ opacity }}>
        <div style={{ position: "absolute", top: 76, left: 0, right: 0, display: "flex", justifyContent: "center" }}>
          <div
            style={{
              width: 1080,
              borderRadius: 18,
              overflow: "hidden",
              border: `1px solid ${C.line}`,
              boxShadow: "0 30px 70px rgba(0,0,0,0.55)",
              background: "#000",
              transform: `translateY(${(1 - enter) * 18}px)`,
            }}
          >
            <Img src={staticFile(scene.image!)} style={{ width: "100%", display: "block", transform: `scale(${imgScale})`, transformOrigin: "top center" }} />
          </div>
        </div>
        <div style={{ position: "absolute", left: 90, right: 90, bottom: 30, opacity }}>
          <div style={{ fontSize: 16, letterSpacing: 3, fontWeight: 700, color: C.accent, marginBottom: 8 }}>{scene.eyebrow}</div>
          <div style={{ fontSize: 30, fontWeight: 750, letterSpacing: -0.7, marginBottom: 10 }}>{scene.title}</div>
          <div style={{ fontSize: 20.5, color: C.muted, lineHeight: 1.34, opacity: bodyOpacity }}>{scene.body}</div>
        </div>
      </AbsoluteFill>
    </Chrome>
  );
};

const Outro: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame, fps, config: { damping: 18 } });
  return (
    <Chrome active={SCENES.length + 1}>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", textAlign: "center", padding: 80, opacity: pop }}>
        <div style={{ fontSize: 72, fontWeight: 800, letterSpacing: -2.5, marginBottom: 26 }}>Install and go.</div>
        <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 28, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 14, padding: "20px 30px" }}>
          <span style={{ color: C.accent }}>$</span> curl -fsSL https://phantom.codes/install | sh
        </div>
        <div style={{ marginTop: 34, fontSize: 25, color: C.muted, lineHeight: 1.5, maxWidth: 1000 }}>
          On Home, check the two tiers. Connect only the accounts you use. Save routing. Start an agent with <span style={{ color: C.text }}>phantom claude</span> or <span style={{ color: C.text }}>phantom codex</span>. Check usage when you want to know what routing did.
        </div>
        <div style={{ marginTop: 40, fontSize: 22, color: C.dim }}>
          github.com/connortessaro/phantom-cli · github.com/connortessaro/phantom-mcp
        </div>
      </AbsoluteFill>
    </Chrome>
  );
};

export const Walkthrough: React.FC = () => {
  let cursor = introFrames;
  return (
    <AbsoluteFill style={{ background: C.bg }}>
      <Sequence durationInFrames={introFrames}>
        <Intro />
      </Sequence>
      {SCENES.map((scene, i) => {
        const from = cursor;
        cursor += sceneFrames[i];
        return (
          <Sequence key={scene.eyebrow} from={from} durationInFrames={sceneFrames[i]}>
            <SceneView scene={scene} index={i} total={sceneFrames[i]} />
          </Sequence>
        );
      })}
      <Sequence from={outroStart} durationInFrames={outroFrames}>
        <Outro />
      </Sequence>
    </AbsoluteFill>
  );
};
