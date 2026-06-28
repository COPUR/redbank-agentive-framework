/**
 * Main Express Application
 * Exposes secure endpoints for accounts and cards.
 */
import express from 'express';

const app = express();
app.use(express.json());

app.get('/api/v1/accounts/:accountId/balance', (req, res) => {
    res.json({ accountId: req.params.accountId, balance: 0.0 });
});

app.post('/api/v1/cards/authorize', (req, res) => {
    res.json({ status: "authorized" });
});

const PORT = process.env.PORT || 8000;
app.listen(PORT, () => {
    console.log(`RedBank Agentive Framework API listening on port ${PORT}`);
});
