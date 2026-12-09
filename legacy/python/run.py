"""Start the app: python run.py"""
import uvicorn

from app import config

if __name__ == "__main__":
    print(f"REstack Social Listening -> http://{config.HOST}:{config.PORT}")
    uvicorn.run("app.main:app", host=config.HOST, port=config.PORT)
