// Vite `?raw` imports of SQL files (tests replay drizzle migrations that change data).
declare module "*.sql?raw" {
  const text: string;
  export default text;
}
