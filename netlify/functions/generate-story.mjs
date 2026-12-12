async function createPreview() {
  const title = document.getElementById("projectTitle").value.trim();
  const prompt = document.getElementById("storyIdea").value.trim();
  const language = document.getElementById("language").value;
  const output = document.getElementById("output");
  const button = document.getElementById("previewButton");

  if (!title || !prompt) {
    alert("Please enter a project title and story idea.");
    return;
  }

  button.disabled = true;
  button.textContent = "Generating your story...";

  output.style.display = "block";
  output.textContent = "Please wait. Your AI story is being created...";

  try {
    const response = await fetch("/.netlify/functions/generate-story", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        prompt: prompt,
        language: language
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Story generation failed.");
    }

    if (!data.story) {
      throw new Error("No story was returned. Please try again.");
    }

    output.textContent =
      "PROJECT: " + title +
      "\nLANGUAGE: " + language +
      "\n\n" + data.story;

  } catch (error) {
    output.textContent = "Error: " + error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Create Story Project Preview ✨";
  }
}
