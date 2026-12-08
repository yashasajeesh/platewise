import express, { type Express, type Request, type Response } from "express";
import cors from "cors";
import dotenv from "dotenv";
import { nutritionRouter } from "./routes/nutrition.routes.js";

// Load environment variables (.env)
dotenv.config();

const app: Express = express();
app.disable("x-powered-by");
const port = process.env.PORT || 3001;

// Permissive CORS configuration to support separate Vercel frontend & Render backend
app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);

// Large body limit for photo base64 payloads
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Root health check for Render / load balancers
app.get("/", (_req: Request, res: Response) => {
  res.json({
    name: "Platewise Backend API",
    status: "healthy",
    docs: "Endpoints under /api/*",
  });
});

// Mount API routes
app.use("/api", nutritionRouter);

// Start server with keep-alive tuned for reverse proxies (Render/Vercel)
const server = app.listen(port, () => {
  console.log(`[Platewise Backend] Server running on port ${port}`);
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

export { app, server };
