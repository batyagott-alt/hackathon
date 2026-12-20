import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import CitizenPage from "./pages/CitizenPage.jsx";

function IntegrationHost() {
  return (
    <main
      dir="rtl"
      lang="he"
      style={{ maxWidth: 720, margin: "4rem auto", padding: "0 1.5rem" }}
    >
      <h1>ממשק השיחה יתחבר כאן</h1>
      <p>רכיב ההמחשה זמין לשילוב בממשקי המוקדנית והאזרח.</p>
      <Link to="/demo">פתיחת סביבת הבדיקה הזמנית</Link>
    </main>
  );
}

function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/demo" element={<CitizenPage />} />
        <Route path="*" element={<IntegrationHost />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;