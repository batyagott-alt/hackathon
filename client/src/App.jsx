import { useEffect, useState } from "react";

function App() {
  const [status, setStatus] = useState("Connecting...");

  useEffect(() => {
    fetch("http://localhost:3000/api/health")
      .then(res => res.json())
      .then(data => setStatus(data.status))
      .catch(() => setStatus("Connection failed"));
  }, []);

  return (
    <div>
      <h1>Hackathon Project</h1>
      <p>Server status: {status}</p>
    </div>
  );
}

export default App;