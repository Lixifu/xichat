type AvatarProps = {
  name: string;
  src?: string;
  size?: "sm" | "md" | "lg" | "xl";
  online?: boolean;
};

const palettes = ["avatar-coral", "avatar-blue", "avatar-violet", "avatar-mint", "avatar-amber"];

export function Avatar({ name, src, size = "md", online }: AvatarProps) {
  const palette = palettes[(name.charCodeAt(0) || 0) % palettes.length];
  return (
    <span className={`avatar avatar-${size} ${palette}`}>
      {src ? <img src={src} alt="" /> : <span>{name.slice(0, 1).toUpperCase()}</span>}
      {online !== undefined && <i className={online ? "is-online" : ""} />}
    </span>
  );
}
