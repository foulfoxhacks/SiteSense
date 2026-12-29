const path = require("node:path");
const express = require("express");

const app = express();
app.set("view engine", "ejs");
app.use(express.static(path.join(__dirname, "..", "public"), { extensions: ["html"] }));
app.use("/assets", express.static(process.env.ASSETS_DIR));

app.get("/dashboard", (req, res) => res.render("dashboard", { title: "Dashboard" }));
app.get("/products/:id", (req, res) => res.render("product", { id: req.params.id }));

app.listen(3000);
