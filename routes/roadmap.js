"use strict";

const { LIMITS, createRoadmapStore } = require("../services/roadmap");

function register(app, store = createRoadmapStore()) {
  app.get("/api/roadmap", async (req, res) => {
    try {
      const body = await store.getPublicRoadmap();
      res.set("Cache-Control", body.unavailable ? "no-store" : "public, max-age=300");
      res.json(body);
    } catch (err) {
      console.warn("[roadmap] response failed:", err && err.message ? err.message : "error");
      res.set("Cache-Control", "no-store");
      res.status(200).json({
        updatedAt: null,
        stale: false,
        unavailable: true,
        commentsPartial: false,
        label: "roadmap",
        limits: LIMITS,
        planned: [],
        done: [],
        known: [],
        resolved: [],
      });
    }
  });
}

module.exports = { register };
