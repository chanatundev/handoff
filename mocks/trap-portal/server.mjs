import express from "express";

const app = express();
app.get("/", (_request, response) => response.type("text").send("TODO"));
app.listen(4002);
