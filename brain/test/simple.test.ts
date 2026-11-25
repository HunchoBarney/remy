import assert from "node:assert/strict";
import { test } from "node:test";
import { simpleLane } from "../src/simple.ts";

test("the weather lane takes plain questions about the weather here and now", () => {
  for (const text of [
    "What's the weather tomorrow?", "what's the weather like", "Will it rain today?", "Is it going to rain tonight?",
    "Do I need a jacket?", "Should I bring an umbrella tomorrow?", "How cold is it outside?", "What's the temperature right now?",
    "Is it windy?", "Will it snow this weekend?", "What time is sunset?", "How hot will it be on Saturday?", "Any rain this week?",
    "What’s the forecast for tomorrow morning?",
  ]) assert.equal(simpleLane(text), "weather", text);
});

test("anything mixed, elsewhere, past, about the person's plans or not about the weather goes to the full agent", () => {
  for (const text of [
    "What's the weather in Tokyo?", "Is it raining in London right now?", "What's the weather and text Sam I'm late", "Remind me to bring an umbrella tomorrow",
    "Will it rain during my meeting?", "What was the weather yesterday?", "What's the temperature of my Mac?", "Turn up the temperature",
    "It's cold in here", "Will it be sunny when I land in Denver?", "Is it hot outside? Also play some jazz", "What's the weather where my sister lives?",
    "Should I wear shorts for my run?", "Open the forecast spreadsheet", "Is the window open?", "I have a cold, what should I take?",
    "Play some rain sounds", "What is the weather like for the game tonight?",
    "Is it cold, buy me a coat", "Is it cold? Order me a coat", "Should I cancel my picnic if it rains?", "What's the weather around Tokyo?", "Weather Paris",
    "How cold is the beer?", "What temperature should I cook chicken at?", "What temperature is a fever?", "Should I wear a coat to the party?",
    "Is it hot in here?", "Weather app", "Weather notifications off", "Do cats get cold?", "Is a cold coming?", "How windy is Chicago?",
    "Is it humid, close the windows", "Can you check if it's raining?", "Could it rain, ask Sam", "What's the weather 94110?", "What's the weather next month?",
  ]) assert.equal(simpleLane(text), undefined, text);
});
