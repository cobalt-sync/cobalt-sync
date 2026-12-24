export type Person = { name: string; tone: "jade" | "iris" };
export type Config = {
  space: string;
  device: string;
  people: Record<string, Person>;
  privateKey: string;
  keys: Record<string, string>;
  relay?: string; // WebSocket address
  server?: string; // HTTPS address for joining and the dashboard
  secret: string;
  ownerRoot?: string;
  epoch?: number;
  history?: string;
};
